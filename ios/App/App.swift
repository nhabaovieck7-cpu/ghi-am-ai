import AVFoundation
import UIKit
import WebKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ app: UIApplication, didFinishLaunchingWithOptions o: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = WebController()
        window?.makeKeyAndVisible()
        return true
    }
}

/// Phục vụ giao diện web nằm trong app và các file ghi âm, qua địa chỉ ghiam://app/...
final class LocalFiles: NSObject, WKURLSchemeHandler {
    func webView(_ w: WKWebView, start task: WKURLSchemeTask) {
        let url = task.request.url!, path = url.path == "/" ? "/index.html" : url.path
        let last = url.lastPathComponent
        let file = path.hasPrefix("/rec/") ? Recorder.dir.appendingPathComponent(last) : Bundle.main.resourceURL!.appendingPathComponent("www").appendingPathComponent(path == "/index.html" ? "index.html" : last)
        guard let d = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            task.didReceive(HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!); task.didFinish(); return
        }
        let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "png": "image/png", "m4a": "audio/mp4", "webmanifest": "application/json"]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": types[file.pathExtension] ?? "application/octet-stream", "Content-Length": String(d.count)])!)
        task.didReceive(d); task.didFinish()
    }
    func webView(_ w: WKWebView, stop task: WKURLSchemeTask) {}
}

final class WebController: UIViewController, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    private var web: WKWebView!
    private let rec = Recorder()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.12, green: 0.25, blue: 0.69, alpha: 1)
        let c = WKWebViewConfiguration()
        c.setURLSchemeHandler(LocalFiles(), forURLScheme: "ghiam")
        c.userContentController.add(self, name: "recorder")
        c.allowsInlineMediaPlayback = true
        c.mediaTypesRequiringUserActionForPlayback = []
        web = WKWebView(frame: view.bounds, configuration: c)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.uiDelegate = self; web.navigationDelegate = self
        view.addSubview(web)
        rec.onPcm = { [weak self] d in let s = d.base64EncodedString(); DispatchQueue.main.async { self?.emit("pcm", s) } }
        rec.onEvent = { [weak self] e, d in self?.emit(e, d) }
        web.load(URLRequest(url: URL(string: "ghiam://app/index.html")!))
        #if DEBUG
        if ProcessInfo.processInfo.environment["SELFTEST"] != nil { selfTest() }
        #endif
    }
    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    private func emit(_ ev: String, _ data: String) {
        let j = String(data: try! JSONSerialization.data(withJSONObject: [ev, data]), encoding: .utf8)!
        web.evaluateJavaScript("window.__native&&__native(...\(j))", completionHandler: nil)
    }

    func userContentController(_ u: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let b = m.body as? [String: Any], let cmd = b["cmd"] as? String else { return }
        switch cmd {
        case "start":
            AVAudioApplicationCompat.requestMic { ok in
                guard ok else { return self.emit("error", "Chưa được phép dùng micro. Vào Cài đặt iPhone > Ghi Âm AI để bật.") }
                do { try self.rec.start(); UIApplication.shared.isIdleTimerDisabled = true; self.emit("started", "") } catch { self.emit("error", error.localizedDescription) }
            }
        case "pause": rec.pause()
        case "resume": rec.resume()
        case "stop":
            UIApplication.shared.isIdleTimerDisabled = false
            // Xin thêm thời gian để nén xong nếu app đang ở nền.
            let bg = UIApplication.shared.beginBackgroundTask(expirationHandler: nil)
            rec.stop { r in
                switch r { case .success(let f): self.emit("stopped", f); case .failure(let e): self.emit("error", e.localizedDescription) }
                UIApplication.shared.endBackgroundTask(bg)
            }
        case "list":
            guard !rec.running else { return emit("files", "[]") }
            DispatchQueue.global().async {
                let s = (try? JSONSerialization.data(withJSONObject: Recorder.leftovers())).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
                DispatchQueue.main.async { self.emit("files", s) }
            }
        case "delete":
            if let f = b["file"] as? String { try? FileManager.default.removeItem(at: Recorder.dir.appendingPathComponent((f as NSString).lastPathComponent)) }
        case "copy": UIPasteboard.general.string = b["text"] as? String
        case "share":
            guard let t = b["text"] as? String else { return }
            var item: Any = t
            if let n = b["name"] as? String {
                let safe = n.components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|")).joined(separator: "-")
                let u = FileManager.default.temporaryDirectory.appendingPathComponent(safe + ".txt")
                if (try? t.write(to: u, atomically: true, encoding: .utf8)) != nil { item = u }
            }
            let a = UIActivityViewController(activityItems: [item], applicationActivities: nil)
            a.popoverPresentationController?.sourceView = view
            a.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
            present(a, animated: true)
        default: break
        }
    }

    // Trang web bị hệ thống dọn khỏi bộ nhớ: file ghi âm vẫn an toàn, nạp lại giao diện.
    func webViewWebContentProcessDidTerminate(_ w: WKWebView) {
        if rec.running { rec.stop { _ in w.reload() } } else { w.reload() }
    }
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler d: @escaping (WKNavigationActionPolicy) -> Void) {
        if let u = a.request.url, u.scheme == "https" || u.scheme == "http" { UIApplication.shared.open(u); d(.cancel) } else { d(.allow) }
    }
    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures f: WKWindowFeatures) -> WKWebView? {
        if let u = a.request.url { UIApplication.shared.open(u) }
        return nil
    }
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler c: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Đóng", style: .default) { _ in c() }); present(a, animated: true)
    }
    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler c: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Huỷ", style: .cancel) { _ in c(false) }); a.addAction(UIAlertAction(title: "Đồng ý", style: .destructive) { _ in c(true) }); present(a, animated: true)
    }
    func webView(_ w: WKWebView, runJavaScriptTextInputPanelWithPrompt m: String, defaultText t: String?, initiatedByFrame f: WKFrameInfo, completionHandler c: @escaping (String?) -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert); a.addTextField { $0.text = t }
        a.addAction(UIAlertAction(title: "Huỷ", style: .cancel) { _ in c(nil) }); a.addAction(UIAlertAction(title: "Lưu", style: .default) { _ in c(a.textFields?.first?.text) }); present(a, animated: true)
    }

    #if DEBUG
    // CI: tự ghi 20 giây, trong lúc đó máy ảo chuyển sang app khác, rồi in độ dài file.
    private func selfTest() {
        func js(_ s: String, _ done: @escaping (Any?) -> Void = { _ in }) { web.callAsyncJavaScript(s, arguments: [:], in: nil, in: .page) { r in done(try? r.get()) } }
        let t: (Double, @escaping () -> Void) -> Void = { DispatchQueue.main.asyncAfter(deadline: .now() + $0, execute: $1) }
        t(4) { js("localStorage.key_gemini='x';document.getElementById('settings').close();localStorage.cap='0';await startRec();return $('recState').textContent+' '+$('recWarn').textContent") { print("SELFTEST start:", $0 ?? "nil") } }
        t(15) { print("SELFTEST state at 15s (0=active 2=background):", UIApplication.shared.applicationState.rawValue, "running:", self.rec.running) }
        t(24) { js("await stopRec();const a=await dbAll();return JSON.stringify({n:a.length,dur:a[0]&&a[0].dur,size:a[0]&&a[0].audio.size,file:a[0]&&await durationOf(a[0].audio),warn:$('recWarn').textContent})") { print("SELFTEST result:", $0 ?? "nil"); print("SELFTEST done") } }
    }
    #endif
}

enum AVAudioApplicationCompat {
    static func requestMic(_ done: @escaping (Bool) -> Void) {
        let main: (Bool) -> Void = { ok in DispatchQueue.main.async { done(ok) } }
        if #available(iOS 17.0, *) { AVAudioApplication.requestRecordPermission(completionHandler: main) } else { AVAudioSession.sharedInstance().requestRecordPermission(main) }
    }
}

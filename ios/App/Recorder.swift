import AVFoundation

/// Ghi micro thành PCM 16 kHz thẳng xuống file. File thô không cần "đóng nắp",
/// nên app bị tắt giữa chừng thì phần đã ghi vẫn nguyên. Khi dừng mới nén sang m4a.
final class Recorder {
    static let dir: URL = {
        let d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("rec")
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        return d
    }()
    var onPcm: ((Data) -> Void)?
    var onEvent: ((String, String) -> Void)?

    private var engine = AVAudioEngine()
    private var handle: FileHandle?
    private var name = ""
    private var paused = false
    private(set) var running = false
    private let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    private let io = DispatchQueue(label: "rec.io")
    private var pending = Data()

    init() {
        let nc = NotificationCenter.default
        nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in self?.interrupted(n) }
        nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] n in
            guard let self, self.running, (n.object as? AVAudioEngine) === self.engine else { return }
            self.restart() // cắm hoặc rút tai nghe
        }
        nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, self.running else { return }
            self.restart()
        }
    }

    func start() throws {
        guard !running else { return }
        name = String(Int(Date().timeIntervalSince1970 * 1000))
        let url = Self.dir.appendingPathComponent(name + ".pcm")
        FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        handle = try FileHandle(forWritingTo: url)
        paused = false
        do { try startEngine() } catch { try? handle?.close(); handle = nil; try? FileManager.default.removeItem(at: url); throw error }
        running = true
    }

    private func startEngine() throws {
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .allowBluetoothA2DP, .defaultToSpeaker])
        try s.setActive(true)
        engine = AVAudioEngine()
        let input = engine.inputNode, inFmt = input.outputFormat(forBus: 0)
        guard inFmt.sampleRate > 0, inFmt.channelCount > 0, let conv = AVAudioConverter(from: inFmt, to: format) else {
            throw NSError(domain: "rec", code: 1, userInfo: [NSLocalizedDescriptionKey: "Không tìm thấy micro"])
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: inFmt) { [weak self] buf, _ in
            guard let self, !self.paused else { return }
            let cap = AVAudioFrameCount(Double(buf.frameLength) * 16000 / inFmt.sampleRate) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: self.format, frameCapacity: cap) else { return }
            var given = false
            conv.convert(to: out, error: nil) { _, st in
                if given { st.pointee = .noDataNow; return nil }
                given = true; st.pointee = .haveData; return buf
            }
            guard out.frameLength > 0, let p = out.int16ChannelData?[0] else { return }
            let d = Data(bytes: p, count: Int(out.frameLength) * 2)
            self.io.async { self.write(d) }
        }
        engine.prepare()
        try engine.start()
    }

    private func write(_ d: Data) {
        do { try handle?.write(contentsOf: d) } catch { DispatchQueue.main.async { self.onEvent?("diskfull", error.localizedDescription) } }
        pending.append(d)
        while pending.count >= 3200 { let c = Data(pending.prefix(3200)); pending.removeFirst(3200); onPcm?(c) }
    }

    private func restart(tries: Int = 0) {
        engine.inputNode.removeTap(onBus: 0); engine.stop()
        do { try startEngine(); onEvent?("resumed", "") } catch {
            onEvent?("interrupted", error.localizedDescription)
            if tries < 60 { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { if self.running { self.restart(tries: tries + 1) } } }
        }
    }

    private func interrupted(_ n: Notification) {
        guard running, let v = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let t = AVAudioSession.InterruptionType(rawValue: v) else { return }
        if t == .began { onEvent?("interrupted", "") } else { restart() }
    }

    func pause() { paused = true }
    func resume() { paused = false; if running && !engine.isRunning { restart() } }

    func stop(_ done: @escaping (Result<String, Error>) -> Void) {
        guard running else { return done(.failure(NSError(domain: "rec", code: 2, userInfo: [NSLocalizedDescriptionKey: "Chưa ghi âm"]))) }
        running = false
        engine.inputNode.removeTap(onBus: 0); engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        let n = name
        io.async {
            try? self.handle?.close(); self.handle = nil; self.pending = Data()
            let r = Result { try Self.encode(n) }
            DispatchQueue.main.async { done(r) }
        }
    }

    /// PCM thô -> m4a. Chỉ xoá bản thô khi bản nén đã xong.
    static func encode(_ name: String) throws -> String {
        let raw = dir.appendingPathComponent(name + ".pcm"), tmp = dir.appendingPathComponent(name + ".tmp.m4a"), out = dir.appendingPathComponent(name + ".m4a")
        try? FileManager.default.removeItem(at: tmp)
        let h = try FileHandle(forReadingFrom: raw); defer { try? h.close() }
        let fmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
        try autoreleasepool {
            let f = try AVAudioFile(forWriting: tmp, settings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32000], commonFormat: .pcmFormatInt16, interleaved: true)
            while let d = try h.read(upToCount: 320_000), d.count >= 2 {
                try autoreleasepool {
                    let n = AVAudioFrameCount(d.count / 2), b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: n)!
                    b.frameLength = n
                    d.withUnsafeBytes { memcpy(b.int16ChannelData![0], $0.baseAddress!, Int(n) * 2) }
                    try f.write(from: b)
                }
            }
        }
        try? FileManager.default.removeItem(at: out)
        try FileManager.default.moveItem(at: tmp, to: out)
        try? FileManager.default.removeItem(at: raw)
        return name + ".m4a"
    }

    /// Các bản ghi còn sót từ lần app bị tắt đột ngột.
    static func leftovers() -> [[String: Any]] {
        let fm = FileManager.default
        for f in (try? fm.contentsOfDirectory(atPath: dir.path)) ?? [] where f.hasSuffix(".pcm") {
            let size = ((try? fm.attributesOfItem(atPath: dir.appendingPathComponent(f).path))?[.size] as? Int) ?? 0
            if size < 32000 { try? fm.removeItem(at: dir.appendingPathComponent(f)) } else { _ = try? encode(String(f.dropLast(4))) }
        }
        return ((try? fm.contentsOfDirectory(atPath: dir.path)) ?? []).filter { $0.hasSuffix(".m4a") && !$0.hasSuffix(".tmp.m4a") }.map { f in
            let a = try? AVAudioFile(forReading: dir.appendingPathComponent(f))
            return ["name": f, "created": Int(f.dropLast(4)) ?? 0, "dur": a.map { Double($0.length) / $0.processingFormat.sampleRate } ?? 0]
        }
    }
}

import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import ScreenCaptureKit

struct MeterConfiguration: Decodable {
    let serverURL: URL
    let token: String
    let reportIntervalMs: Int?
}

struct MeterSample: Encodable {
    let rms: Double
    let peak: Double
    let sourceActive: Bool
}

// Only aggregate numbers survive each reporting window. PCM is never saved.
final class AudioAccumulator: NSObject, SCStreamOutput, @unchecked Sendable {
    private let lock = NSLock()
    private var squares = 0.0
    private var samples = 0
    private var peak = 0.0
    private var lastAudioAt = 0.0
    private var lastRms = 0.0
    private var lastPeak = 0.0

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, CMSampleBufferDataIsReady(buffer),
              let description = CMSampleBufferGetFormatDescription(buffer) else { return }
        let frames = CMSampleBufferGetNumSamples(buffer)
        guard frames > 0 else { return }
        let format = AVAudioFormat(cmAudioFormatDescription: description)
        guard format.commonFormat == .pcmFormatFloat32,
              let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)) else { return }
        pcm.frameLength = AVAudioFrameCount(frames)
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(buffer, at: 0, frameCount: Int32(frames), into: pcm.mutableAudioBufferList) == noErr else { return }

        var squareSum = 0.0
        var count = 0
        var maximum = 0.0
        for audioBuffer in UnsafeMutableAudioBufferListPointer(pcm.mutableAudioBufferList) {
            guard let data = audioBuffer.mData else { continue }
            let values = data.assumingMemoryBound(to: Float.self)
            let length = Int(audioBuffer.mDataByteSize) / MemoryLayout<Float>.size
            for index in 0..<length {
                let value = min(1.0, abs(Double(values[index])))
                guard value.isFinite else { continue }
                squareSum += value * value
                maximum = max(maximum, value)
                count += 1
            }
        }
        lock.lock()
        squares += squareSum
        samples += count
        peak = max(peak, maximum)
        if count > 0 { lastAudioAt = ProcessInfo.processInfo.systemUptime }
        lock.unlock()
    }

    func takeSample() -> MeterSample {
        lock.lock()
        defer { lock.unlock() }
        if samples > 0 {
            lastRms = min(1, sqrt(squares / Double(samples)))
            lastPeak = min(1, max(peak, lastRms))
        }
        // A faster reporting tick can fall between PCM callbacks; do not invent silence.
        let active = ProcessInfo.processInfo.systemUptime - lastAudioAt < 0.5
        let result = MeterSample(rms: active ? lastRms : 0, peak: active ? lastPeak : 0,
                                 sourceActive: active)
        squares = 0
        samples = 0
        peak = 0
        return result
    }
}

@MainActor
final class AudioMeterApp: NSObject, NSApplicationDelegate, SCStreamDelegate {
    private let accumulator = AudioAccumulator()
    private let audioQueue = DispatchQueue(label: "com.desknest.audio-meter.samples", qos: .userInitiated)
    private var stream: SCStream?
    private var timer: Timer?
    private var configuration: MeterConfiguration?
    private var statusItem: NSStatusItem!
    private let infoItem = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private var posting = false
    private var starting = false
    private var generation = 0
    private var lastStatusAt = 0.0
    private var socket: URLSessionWebSocketTask?
    private var nextSocketAttemptAt = 0.0
    private var directRate: Double?
    private let session: URLSession = {
        let options = URLSessionConfiguration.ephemeral
        options.timeoutIntervalForRequest = 1
        options.timeoutIntervalForResource = 2
        options.httpMaximumConnectionsPerHost = 1
        return URLSession(configuration: options)
    }()
    private var configurationURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/DeskNest/audio-meter.json")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "VU"
        let menu = NSMenu()
        menu.addItem(infoItem)
        menu.addItem(.separator())
        for (title, action) in [
            ("Start / retry capture", #selector(startTapped)),
            ("Stop capture", #selector(stopTapped)),
            ("Recording permission settings", #selector(openPermissions)),
            ("Open configuration", #selector(openConfiguration)),
            ("Quit DeskNest Audio Meter", #selector(quit)),
        ] {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            menu.addItem(item)
        }
        statusItem.menu = menu
        Task { await startCapture() }
    }

    @objc private func startTapped() { Task { await startCapture(requestPermission: true) } }
    @objc private func stopTapped() { Task { await stopCapture() } }
    @objc private func quit() { NSApplication.shared.terminate(nil) }
    @objc private func openConfiguration() { NSWorkspace.shared.open(configurationURL) }
    @objc private func openPermissions() {
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!)
    }

    private func startCapture(requestPermission: Bool = false) async {
        guard !starting, stream == nil else { return }
        starting = true
        generation += 1
        let attempt = generation
        defer { starting = false }
        do {
            let config = try JSONDecoder().decode(MeterConfiguration.self, from: Data(contentsOf: configurationURL))
            guard ["http", "https", "ws", "wss"].contains(config.serverURL.scheme ?? ""), !config.token.isEmpty else {
                throw NSError(domain: "DeskNest", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid server URL or missing token"])
            }
            configuration = config
            if !CGPreflightScreenCaptureAccess() {
                // Ask only after an explicit menu action, never on every launch.
                if requestPermission { _ = CGRequestScreenCaptureAccess() }
                guard CGPreflightScreenCaptureAccess() else {
                    infoItem.title = "Enable recording access, then quit and reopen this app"
                    statusItem.button?.title = "VU permission"
                    return
                }
            }
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard attempt == generation else { return }
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                throw NSError(domain: "DeskNest", code: 2, userInfo: [NSLocalizedDescriptionKey: "No active display available for system audio capture"])
            }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let options = SCStreamConfiguration()
            options.capturesAudio = true
            options.excludesCurrentProcessAudio = true
            options.sampleRate = 48000
            options.channelCount = 2
            options.width = 2
            options.height = 2
            options.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            options.showsCursor = false
            if #available(macOS 15.0, *) { options.captureMicrophone = false }
            let capture = SCStream(filter: filter, configuration: options, delegate: self)
            try capture.addStreamOutput(accumulator, type: .audio, sampleHandlerQueue: audioQueue)
            stream = capture
            try await capture.startCapture()
            guard attempt == generation else { try? await capture.stopCapture(); return }
            let interval = Double(max(20, min(500, config.reportIntervalMs ?? 20))) / 1000
            let reportTimer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.publishLevel() }
            }
            timer = reportTimer
            RunLoop.main.add(reportTimer, forMode: .common)
            infoItem.title = "Capturing system audio; sending levels only"
            statusItem.button?.title = "VU live"
        } catch {
            stream = nil
            infoItem.title = "Capture failed: \(error.localizedDescription)"
            statusItem.button?.title = "VU retry"
        }
    }

    private func stopCapture() async {
        generation += 1
        timer?.invalidate()
        timer = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        directRate = nil
        if let active = stream { try? await active.stopCapture() }
        stream = nil
        infoItem.title = "Stopped; LEDs clear after the stale timeout"
        statusItem.button?.title = "VU stopped"
    }

    private func publishLevel() {
        guard !posting, stream != nil, let config = configuration else { return }
        let direct = ["ws", "wss"].contains(config.serverURL.scheme ?? "")
        let connection = direct ? directConnection(config) : nil
        if direct && connection == nil { return }
        let sample = accumulator.takeSample()
        let attempt = generation
        posting = true
        Task {
            defer { posting = false }
            do {
                let payload = try JSONEncoder().encode(sample)
                var code = 204
                if let connection {
                    try await connection.send(.string(String(decoding: payload, as: UTF8.self)))
                } else {
                    var request = URLRequest(url: config.serverURL, cachePolicy: .reloadIgnoringLocalCacheData)
                    request.httpMethod = "POST"
                    request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
                    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                    request.httpBody = payload
                    let (_, response) = try await session.data(for: request)
                    code = (response as? HTTPURLResponse)?.statusCode ?? 0
                }
                guard attempt == generation else { return }
                let now = ProcessInfo.processInfo.systemUptime
                if now - lastStatusAt >= 1 {
                    lastStatusAt = now
                    let db = sample.rms > 0 ? max(-80, 20 * log10(sample.rms)) : -80
                    statusItem.button?.title = code == 204 ? "VU \(Int(db)) dB" : "VU HTTP \(code)"
                    if direct {
                        infoItem.title = directRate.map { String(format: "ESP direct: %.1f readings/second received", $0) } ?? "Streaming system-audio levels directly to the ESP"
                    } else {
                        infoItem.title = code == 204 ? "Sending system-audio levels to the server" : "Server rejected levels: HTTP \(code)"
                    }
                }
            } catch {
                guard attempt == generation else { return }
                if let connection { closeDirectConnection(connection) }
                statusItem.button?.title = "VU offline"
                infoItem.title = "Cannot reach the audio destination: \(error.localizedDescription)"
            }
        }
    }

    private func directConnection(_ config: MeterConfiguration) -> URLSessionWebSocketTask? {
        if let socket { return socket }
        guard ProcessInfo.processInfo.systemUptime >= nextSocketAttemptAt else { return nil }
        var request = URLRequest(url: config.serverURL)
        request.setValue(config.token, forHTTPHeaderField: "X-DeskNest-Token")
        let connection = session.webSocketTask(with: request)
        socket = connection
        connection.resume()
        Task { await receiveDirectStatus(connection) }
        return connection
    }

    private func receiveDirectStatus(_ connection: URLSessionWebSocketTask) async {
        do {
            while socket === connection {
                let message = try await connection.receive()
                let data: Data
                switch message {
                case .data(let bytes): data = bytes
                case .string(let text): data = Data(text.utf8)
                @unknown default: continue
                }
                guard socket === connection else { return }
                if let status = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let rate = status["receivedPerSecond"] as? Double, rate.isFinite {
                    directRate = rate
                }
            }
        } catch { closeDirectConnection(connection) }
    }

    private func closeDirectConnection(_ connection: URLSessionWebSocketTask) {
        guard socket === connection else { return }
        connection.cancel(with: .goingAway, reason: nil)
        socket = nil
        directRate = nil
        nextSocketAttemptAt = ProcessInfo.processInfo.systemUptime + 1
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { @MainActor in
            self.timer?.invalidate()
            self.timer = nil
            self.stream = nil
            self.socket?.cancel(with: .goingAway, reason: nil)
            self.socket = nil
            self.infoItem.title = "Capture stopped: \(error.localizedDescription)"
            self.statusItem.button?.title = "VU retry"
        }
    }
}

@main
struct AudioMeterMain {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = AudioMeterApp()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }
}

import CryptoKit
import Foundation
import ImageIO
import zlib

func isPNGSequenceTool(_ tool: String) -> Bool {
    tool == "png-svga" || tool == "png-pag"
}

struct PNGSequence: Sendable {
    let source: URL
    let frames: [URL]

    static func collect(_ urls: [URL]) throws -> [Self] {
        func isPNG(_ url: URL) -> Bool {
            url.pathExtension.lowercased() == "png" && !url.lastPathComponent.hasPrefix(".")
        }
        var groups: [Self] = []
        var files: [URL] = []
        var seen: Set<URL> = []
        for url in urls.map(\.standardizedFileURL) where seen.insert(url).inserted {
            if (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
                let children = try FileManager.default.contentsOfDirectory(
                    at: url, includingPropertiesForKeys: [.isRegularFileKey], options: .skipsHiddenFiles
                )
                let frames = children.lazy.filter {
                    isPNG($0) && (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
                }
                groups.append(Self(source: url, frames: sorted(Array(frames.prefix(3001)))))
            } else if isPNG(url) {
                files.append(url)
            }
        }
        if let first = files.first {
            groups.append(Self(source: first.deletingLastPathComponent(), frames: sorted(files)))
        }
        return groups
    }

    private static func sorted(_ frames: [URL]) -> [URL] {
        frames.sorted {
            let order = $0.lastPathComponent.compare(
                $1.lastPathComponent, options: [.caseInsensitive, .numeric], locale: Locale(identifier: "en_US_POSIX")
            )
            return order == .orderedSame ? $0.path < $1.path : order == .orderedAscending
        }
    }

    static func readFrame(_ url: URL, decode: Bool = false) throws -> (data: Data, width: Int, height: Int) {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard values.isRegularFile == true, let size = values.fileSize, (33...64*1024*1024).contains(size) else {
            throw FrameError("\(url.lastPathComponent) 为空或超过单帧 64 MB 上限。")
        }
        let data = try Data(contentsOf: url)
        guard (33...64*1024*1024).contains(data.count),
              data.starts(with: [137,80,78,71,13,10,26,10]) else {
            throw FrameError("\(url.lastPathComponent) 不是有效的 PNG。")
        }
        let dimensions: (Int, Int) = try data.withUnsafeBytes { bytes in
            func number(_ offset: Int) -> Int {
                Int(bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self).bigEndian)
            }
            guard number(8) == 13, number(12) == 0x49484452 else {
                throw FrameError("PNG 文件头无效：\(url.lastPathComponent)")
            }
            let width = number(16), height = number(20)
            guard (1...4096).contains(width), (1...4096).contains(height) else {
                throw FrameError("PNG 尺寸须在 1–4096 像素之间：\(url.lastPathComponent)")
            }
            var offset = 8, hasImageData = false
            while offset + 12 <= bytes.count {
                let size = number(offset), type = number(offset + 4)
                offset += 12 + size
                guard offset <= bytes.count else { break }
                if type == 0x6163544C { throw FrameError("请使用静态 PNG 帧：\(url.lastPathComponent)") }
                if type == 0x49444154 { hasImageData = true }
                if type == 0x49454E44, size == 0, hasImageData { return (width, height) }
            }
            throw FrameError("PNG 数据不完整：\(url.lastPathComponent)")
        }
        if decode {
            let options = [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
            guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                  CGImageSourceCreateImageAtIndex(source, 0, options) != nil,
                  CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else {
                throw FrameError("无法解码 PNG：\(url.lastPathComponent)")
            }
        }
        return (data, dimensions.0, dimensions.1)
    }

    func inspect(fps: Int) throws -> (AnimationInfo, Int) {
        guard (1...3000).contains(frames.count) else { throw FrameError("每组需要 1–3000 张静态 PNG。") }
        var width = 0, height = 0, bytes = 0
        for url in frames {
            let frame = try Self.readFrame(url)
            if width == 0 { width = frame.width; height = frame.height }
            guard frame.width == width, frame.height == height else {
                throw FrameError("序列帧尺寸必须一致：\(url.lastPathComponent)")
            }
            bytes += frame.data.count
            guard bytes <= 512*1024*1024 else { throw FrameError("每组 PNG 总体积不能超过 512 MB。") }
        }
        guard width * height * frames.count <= 1_000_000_000 else {
            throw FrameError("序列总像素量过大，请减少帧数或缩小尺寸。")
        }
        return (AnimationInfo(width: width, height: height, fps: fps, frames: frames.count), bytes)
    }
}

func encodeSequenceSVGA(directory: URL, info: AnimationInfo) throws -> Data {
    struct Image {
        let png: Data
        var positions: Set<Int>
    }
    var imageIndices: [SHA256.Digest: Int] = [:], images: [Image] = [], imageBytes = 0
    for index in 0..<info.frames {
        try Task.checkCancellation()
        let png = try Data(contentsOf: directory.appendingPathComponent(String(format: "%06d.png", index)))
        let hash = SHA256.hash(data: png)
        if let existing = imageIndices[hash] {
            images[existing].positions.insert(index)
        } else {
            imageBytes += png.count
            guard imageBytes <= 120*1024*1024, (images.count + 1) * info.frames <= 1_000_000 else {
                throw FrameError("SVGA 序列过大，请减少帧数或缩小图片。")
            }
            imageIndices[hash] = images.count
            images.append(Image(png: png, positions: [index]))
        }
    }
    var params = Data()
    params.writeFloat(1, Float(info.width)); params.writeFloat(2, Float(info.height))
    params.writeInteger(3, info.fps); params.writeInteger(4, info.frames)
    var layout = Data(), identity = Data(), keyframe = Data(), visible = Data(), hidden = Data()
    layout.writeFloat(3, Float(info.width)); layout.writeFloat(4, Float(info.height))
    identity.writeFloat(1, 1); identity.writeFloat(4, 1)
    keyframe.writeFloat(1, 1); keyframe.writeMessage(2, layout); keyframe.writeMessage(3, identity)
    visible.writeMessage(2, keyframe)
    keyframe = Data(); keyframe.writeFloat(1, 0); hidden.writeMessage(2, keyframe)
    // A SpriteEntity has a fixed image key. Only its matching frames are visible.
    var movie = Data()
    movie.writeMessage(1, Data("2.0".utf8)); movie.writeMessage(2, params)
    for (index, image) in images.enumerated() {
        try Task.checkCancellation()
        let name = Data("frame_\(index)".utf8)
        var bitmap = Data(), sprite = Data()
        bitmap.writeMessage(1, name); bitmap.writeMessage(2, image.png)
        movie.writeMessage(3, bitmap)
        sprite.writeMessage(1, name)
        for frame in 0..<info.frames { sprite.append(image.positions.contains(frame) ? visible : hidden) }
        movie.writeMessage(4, sprite)
    }
    var compressed = Data(count: Int(compressBound(uLong(movie.count))))
    var length = uLongf(compressed.count)
    let status = compressed.withUnsafeMutableBytes { dest in
        movie.withUnsafeBytes { input in
            compress2(dest.bindMemory(to: Bytef.self).baseAddress, &length,
                      input.bindMemory(to: Bytef.self).baseAddress, uLong(movie.count), Z_DEFAULT_COMPRESSION)
        }
    }
    guard status == Z_OK else { throw FrameError("SVGA 编码失败。") }
    guard length <= 64*1024*1024 else { throw FrameError("SVGA 输出超过 64 MB，请减少帧数或缩小图片。") }
    compressed.count = Int(length)
    return compressed
}

private extension Data {
    mutating func writeVarint(_ number: Int) {
        var value = number
        while value > 127 {
            append(UInt8(value & 127) | 128)
            value >>= 7
        }
        append(UInt8(value))
    }
    mutating func writeInteger(_ field: Int, _ value: Int) {
        writeVarint(field * 8); writeVarint(value)
    }
    mutating func writeMessage(_ field: Int, _ value: Data) {
        writeVarint(field * 8 + 2); writeVarint(value.count); append(value)
    }
    mutating func writeFloat(_ field: Int, _ value: Float) {
        writeVarint(field * 8 + 5)
        var bits = value.bitPattern.littleEndian
        Swift.withUnsafeBytes(of: &bits) { append(contentsOf: $0) }
    }
}

@MainActor extension App {
    func addSequences(_ urls: [URL], tool: String) {
        Task {
            do {
                let groups = try await Task.detached(priority: .userInitiated) { try PNGSequence.collect(urls) }.value
                var added: [Entry] = []
                for group in groups where entries.count < 100 {
                    let duplicate = entries.contains {
                        guard $0.tool == tool, let sequence = $0.sequence else { return false }
                        return sequence.frames == group.frames && (!group.frames.isEmpty || sequence.source == group.source)
                    }
                    if duplicate { continue }
                    let entry = Entry(url: group.source, bytes: 0, tool: tool)
                    entry.sequence = group
                    entry.stage = "读取 PNG 序列"
                    entries.append(entry)
                    added.append(entry)
                }
                if groups.isEmpty { toast("请选择 PNG 文件，或选择包含 PNG 的文件夹。") }
                if activeTool == tool, let first = added.first { selected = first.id }
                snapshot()
                for entry in added {
                    guard let sequence = entry.sequence else { continue }
                    do {
                        let fps = settings.sequenceFPS
                        let (info, bytes) = try await Task.detached(priority: .userInitiated) {
                            try sequence.inspect(fps: fps)
                        }.value
                        entry.info = info
                        entry.bytes = bytes
                        entry.status = "ready"
                        entry.stage = "等待处理"
                    } catch {
                        entry.status = "error"
                        entry.stage = "无法读取"
                        entry.error = error.localizedDescription
                    }
                    snapshot()
                    if selected == entry.id { loadPreview(entry) }
                }
                if smokeRun {
                    guard added.contains(where: { $0.status == "ready" }) else {
                        failSmoke(added.first?.error ?? "no PNG sequence")
                        return
                    }
                    startAll()
                }
            } catch {
                if smokeRun { failSmoke(error.localizedDescription) }
                else { toast("无法读取序列：" + error.localizedDescription) }
            }
        }
    }

    func convertPNGSequence(_ entry: Entry) async throws {
        guard let sequence = entry.sequence, var info = entry.info else { throw FrameError("缺少序列参数。") }
        info.fps = settings.sequenceFPS
        let tool = entry.tool
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("frame-" + UUID().uuidString)
        let frames = temp.appendingPathComponent("frames", isDirectory: true)
        try FileManager.default.createDirectory(at: frames, withIntermediateDirectories: true)
        tempDir = temp
        defer { encoder = nil; tempDir = nil; try? FileManager.default.removeItem(at: temp) }

        var bytes = 0
        let width = info.width, height = info.height
        for (index, url) in sequence.frames.enumerated() {
            if stopRequested { throw CancellationError() }
            let target = frames.appendingPathComponent(String(format: "%06d.png", index))
            bytes += try await Task.detached(priority: .userInitiated) {
                let frame = try PNGSequence.readFrame(url, decode: true)
                guard frame.width == width, frame.height == height else {
                    throw FrameError("源帧尺寸已变更，请重新添加序列。")
                }
                try frame.data.write(to: target)
                return frame.data.count
            }.value
            guard bytes <= 512*1024*1024 else { throw FrameError("每组 PNG 总体积不能超过 512 MB。") }
            if index % 5 == 0 || index + 1 == info.frames {
                entry.progress = (index + 1) * 74 / info.frames
                entry.stage = "准备 PNG · \(index+1)/\(info.frames) 帧"
                snapshot()
            }
        }

        if stopRequested { throw CancellationError() }
        let file: URL, ext: String
        entry.stage = tool == "png-svga" ? "编码 SVGA" : "编码 PAG"
        entry.progress = 75
        snapshot()
        if tool == "png-svga" {
            ext = "svga"
            file = temp.appendingPathComponent("animation.svga")
            let data = try await Task.detached(priority: .userInitiated) { [info] in
                try encodeSequenceSVGA(directory: frames, info: info)
            }.value
            try data.write(to: file)
        } else {
            ext = "pag"
            try await encode(frames: frames, fps: info.fps, entry: entry)
            file = temp.appendingPathComponent("frames.pag")
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            guard try handle.read(upToCount: 3) == Data("PAG".utf8) else {
                throw FrameError("转换器没有生成有效的 PAG 文件。")
            }
            guard try handle.seekToEnd() <= 256*1024*1024 else { throw FrameError("PAG 输出超过 256 MB。") }
        }
        if stopRequested { throw CancellationError() }
        let stem = entry.url.lastPathComponent.isEmpty ? "PNG 序列" : entry.url.lastPathComponent
        let target = try outputTarget(stem: stem, ext: ext)
        do { try FileManager.default.copyItem(at: file, to: target) }
        catch { throw FrameError("保存失败，请检查输出文件夹权限和可用磁盘空间。") }
        entry.output = target
        entry.outputBytes = (try? target.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        entry.resultFrames = info.frames
        entry.resultNote = "\(info.width)×\(info.height) · \(info.fps) fps · \(info.frames) 帧 · 保留透明背景"
    }
}

import CoreGraphics

/// Offline, source-local detector. Start a new instance when the source or geometry changes.
struct DiveDelta {
    enum Change {
        // Top-left normalized bounds describe the change, excluding the OCR padding.
        case appeared(id: Int, rect: CGRect, crop: CGImage)
        case disappeared(id: Int)
        case scene
    }
    enum Failure: Error { case image, changedGeometry }

    struct Frame {
        let image: CGImage
        fileprivate let pixels: [UInt32]
        fileprivate let width, height: Int

        init(_ image: CGImage) throws {
            self.image = image
            let scale = min(1, 320.0 / Double(max(image.width, image.height)))
            width = max(1, Int((Double(image.width) * scale).rounded()))
            height = max(1, Int((Double(image.height) * scale).rounded()))
            let thumb = try Self.bitmap(image, width, height)
            guard let data = thumb.data else { throw Failure.image }
            let count = width * height
            pixels = withExtendedLifetime(thumb) {
                Array(UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt32.self), count: count))
            }
        }

        fileprivate static func bitmap(_ image: CGImage, _ width: Int, _ height: Int) throws -> CGContext {
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                                      CGBitmapInfo.byteOrder32Big.rawValue) else { throw Failure.image }
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return context
        }
    }

    private struct Region {
        let id: Int
        let bounds: CGRect
        let background: [UInt32]
    }
    private var previous = [UInt32]()
    private var width = 0, height = 0, nextID = 0
    private var visible = [Region]()
    private(set) var dropped = 0

    private static func changed(_ a: UInt32, _ b: UInt32) -> Bool {
        if a == b { return false }
        let red = Int(a & 255) - Int(b & 255)
        let green = Int(a >> 8 & 255) - Int(b >> 8 & 255)
        let blue = Int(a >> 16 & 255) - Int(b >> 16 & 255)
        return max(abs(red), abs(green), abs(blue)) >= 32
    }

    // Merge connected 8 × 8 tiles, keeping the pixel bounds for narrow banners.
    private func changes(_ frame: Frame) -> (scene: Bool, regions: [CGRect]) {
        let w = frame.width, h = frame.height
        let cols = (w + 7) / 8, rows = (h + 7) / 8
        var tiles = [CGRect](repeating: .null, count: cols * rows)
        var coverage = 0
        for index in tiles.indices {
            let x = index % cols * 8, y = index / cols * 8
            var left = w, top = h, right = 0, bottom = 0, count = 0
            for j in y..<min(y+8, h) {
                for i in x..<min(x+8, w) {
                    let p = j*w + i
                    if Self.changed(previous[p], frame.pixels[p]) {
                        count += 1
                        left = min(left, i)
                        right = max(right, i)
                        top = min(top, j)
                        bottom = max(bottom, j)
                    }
                }
            }
            if count >= 8 {
                tiles[index] = CGRect(x: left, y: top, width: right-left+1, height: bottom-top+1)
                coverage += min(w-x, 8) * min(h-y, 8)
            }
        }
        if coverage * 100 > w*h * 45 { return (true, []) }
        var result = [CGRect]()
        for index in tiles.indices where !tiles[index].isNull {
            var stack = [index], bounds = tiles[index]
            tiles[index] = .null
            while let p = stack.popLast() {
                let x = p % cols, y = p / cols
                for j in max(0,y-1)...min(rows-1,y+1) {
                    for i in max(0,x-1)...min(cols-1,x+1) {
                        let q = j*cols+i
                        if !tiles[q].isNull {
                            bounds = bounds.union(tiles[q])
                            tiles[q] = .null
                            stack.append(q)
                        }
                    }
                }
            }
            result.append(bounds)
        }
        return (false, result)
    }

    private func patch(_ bounds: CGRect, _ pixels: [UInt32], stride: Int) -> [UInt32] {
        var values = [UInt32]()
        for y in Int(bounds.minY)..<Int(bounds.maxY) {
            let offset = y*stride + Int(bounds.minX)
            values.append(contentsOf: pixels[offset..<(offset + Int(bounds.width))])
        }
        return values
    }

    mutating func push(_ frame: Frame) throws -> [Change] {
        let image = frame.image
        if previous.isEmpty {
            width = image.width
            height = image.height
            previous = frame.pixels
            return []
        }
        guard image.width == width, image.height == height else { throw Failure.changedGeometry }
        if previous == frame.pixels { return [] }
        defer { previous = frame.pixels }
        let w = CGFloat(frame.width), h = CGFloat(frame.height)
        var events = [Change](), bytes = 0, crops = 0
        let delta = changes(frame)
        if delta.scene {
            events += visible.map { .disappeared(id: $0.id) }
            visible.removeAll()
            events.append(.scene)
            return events
        }
        for bounds in delta.regions {
            // Carry the original background through replacements, even if the new bounds shift.
            var background = patch(bounds, previous, stride: frame.width)
            for i in visible.indices.reversed() {
                let old = visible[i], common = old.bounds.intersection(bounds)
                guard !common.isNull, common.width * common.height >= old.bounds.width * old.bounds.height / 2 else {
                    continue
                }
                visible.remove(at: i)
                events.append(.disappeared(id: old.id))
                let length = Int(common.width)
                for y in Int(common.minY)..<Int(common.maxY) {
                    let src = (y - Int(old.bounds.minY)) * Int(old.bounds.width) + Int(common.minX - old.bounds.minX)
                    let dst = (y - Int(bounds.minY)) * Int(bounds.width) + Int(common.minX - bounds.minX)
                    background.replaceSubrange(dst..<(dst+length), with: old.background[src..<(src+length)])
                }
            }
            if background == patch(bounds, frame.pixels, stride: frame.width) { continue }
            let rect = CGRect(x: bounds.minX/w, y: bounds.minY/h, width: bounds.width/w, height: bounds.height/h)
            let full = CGRect(x: 0, y: 0, width: width, height: height)
            let area = rect.applying(CGAffineTransform(scaleX: full.width, y: full.height))
                           .insetBy(dx: -12, dy: -12).integral.intersection(full)
            let size = Int(area.width) * Int(area.height) * 4
            guard visible.count < 32, crops < 8, bytes + size <= 32 << 20 else { dropped += 1; continue }
            // Copy the small area. A CGImage subimage alone can keep the entire source buffer alive.
            guard let part = image.cropping(to: area),
                  let crop = try Frame.bitmap(part, part.width, part.height).makeImage() else { throw Failure.image }
            nextID += 1
            bytes += size
            crops += 1
            visible.append(Region(id: nextID, bounds: bounds, background: background))
            events.append(.appeared(id: nextID, rect: rect, crop: crop))
        }
        return events
    }
}

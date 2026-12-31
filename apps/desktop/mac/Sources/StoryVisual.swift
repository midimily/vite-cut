import Foundation
import ImageIO
import Vision

/// Optional, local-only observations of a single evidence thumbnail. The actor
/// keeps CPU work off the UI and processes at most one image at a time per scan.
actor StoryVisual {
    private static let names = [
        "ocean":"海面", "beach":"沙滩", "shore":"岸边", "river":"河流", "lake":"湖面",
        "waterfall":"瀑布", "water_body":"水面", "mountain":"山", "hill":"山丘",
        "forest":"树林", "flower":"花", "tree":"树", "garden":"花园", "grass":"草地",
        "blue_sky":"蓝天", "night_sky":"夜空", "snow":"雪", "rainbow":"彩虹",
        "sunset_sunrise":"天边的日光", "fireworks":"烟花", "park":"公园", "cityscape":"城市",
        "building":"建筑", "tower":"塔", "lighthouse":"灯塔", "road":"道路", "bridge":"桥",
        "street":"街道", "train_station":"车站", "train_real":"火车", "bicycle":"自行车",
        "airplane":"飞机", "car":"汽车", "boat":"船", "sailboat":"帆船", "umbrella":"伞",
        "balloon":"气球", "guitar":"吉他", "piano":"钢琴", "book":"书", "bookshelf":"书架",
        "dog":"狗", "cat":"猫", "bird":"鸟", "horse":"马", "butterfly":"蝴蝶",
        "cake":"蛋糕", "dessert":"甜点", "fruit":"水果", "bread":"面包", "coffee":"咖啡",
        "food":"食物", "tableware":"餐具", "plate":"盘子", "kitchen_room":"厨房",
        "window":"窗户", "table":"桌子", "chair":"椅子", "candle":"蜡烛"
    ]

    func inspect(_ jpeg: Data) -> (motif: String?, tone: String?, patch: String?) {
        autoreleasepool {
            guard !Task.isCancelled, jpeg.count < 512_000,
                  let src = CGImageSourceCreateWithData(jpeg as CFData,nil),
                  CGImageSourceGetType(src) as String? == "public.jpeg",
                  let image = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                      kCGImageSourceCreateThumbnailFromImageAlways:true, kCGImageSourceThumbnailMaxPixelSize:384
                  ] as CFDictionary) else { return (nil,nil,nil) }
            let (tone, textured, patch) = Self.palette(image)
            guard textured, !Task.isCancelled else { return (nil,tone,patch) }
            let request = VNClassifyImageRequest()
            do { try VNImageRequestHandler(cgImage:image,options:[:]).perform([request]) }
            catch { return (nil,tone,patch) }
            let observations = request.results ?? []
            guard !observations.contains(where: {
                ($0.identifier == "illustrations" || $0.identifier == "screenshot") && $0.confidence >= 0.45
            }) else { return (nil,tone,patch) }
            let strong = observations.filter { $0.confidence >= 0.85 && Self.names[$0.identifier] != nil }
            if strong.contains(where: { $0.identifier == "table" }),
               strong.contains(where: { $0.identifier == "food" || $0.identifier == "tableware" }) {
                return ("餐桌",tone,patch)
            }
            let best = strong.max { $0.confidence < $1.confidence }
            return (best.flatMap { Self.names[$0.identifier] },tone,patch)
        }
    }

    private static func palette(_ image: CGImage) -> (tone: String?, textured: Bool, patch: String?) {
        let size = 40, count = size * size
        guard let space = CGColorSpace(name:CGColorSpace.sRGB),
              let ctx = CGContext(data:nil,width:size,height:size,bitsPerComponent:8,bytesPerRow:size*4,
                  space:space,bitmapInfo:CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue),
              let ptr = ctx.data?.assumingMemoryBound(to:UInt8.self) else { return (nil,false,nil) }
        ctx.draw(image,in:CGRect(x:0,y:0,width:size,height:size))
        var xs = [Int](), ys = [Int]()
        var colors = [Int:Int](), votes = [String:Int]()
        for i in stride(from:0,to:count*4,by:4) {
            let r = Int(ptr[i]), g = Int(ptr[i+1]), b = Int(ptr[i+2])
            colors[(r/32)*64 + (g/32)*8 + b/32, default:0] += 1
            let hi = max(r,g,b), range = hi - min(r,g,b)
            if hi-range > 210 && range < 32 {
                xs.append((i/4)%size)
                ys.append(i/4/size)
            }
            guard hi >= 70, range * 3 >= hi else { continue }
            let hue: Int
            if hi == r { hue = (360 + (g-b)*60/range) % 360 }
            else if hi == g { hue = 120 + (b-r)*60/range }
            else { hue = 240 + (r-g)*60/range }
            let name: String
            switch hue {
            case 14..<43: name = "橙色"
            case 43..<74: name = "黄色"
            case 74..<165: name = "绿色"
            case 165..<195: name = "青色"
            case 195..<255: name = "蓝色"
            case 255..<305: name = "紫色"
            case 305..<345: name = "玫红色"
            default: name = "红色"
            }
            votes[name,default:0] += 1
        }
        // Suppress object claims on flat artwork, icons and calibration patterns.
        let textured = colors.count >= 18 && colors.values.sorted(by:>).prefix(3).reduce(0,+) < count*7/10
        // Describe a compact bright area only when it stands apart from a dominant
        // colour. Never infer that two regions belong to the same tracked object.
        var patch: String?
        if (16...224).contains(xs.count), let left = xs.min(), let right = xs.max(),
           let top = ys.min(), let bottom = ys.max(),
           (right-left+1)*(bottom-top+1) <= 2*xs.count {
            let x = xs.reduce(0,+)/xs.count, y = ys.reduce(0,+)/ys.count
            patch = y < 12 ? "上方" : y > 27 ? "下方" : x < 13 ? "左侧" : x > 26 ? "右侧" : "中间"
        }
        let ordered = votes.sorted { $0.value > $1.value }
        guard let top = ordered.first, top.value >= count*45/100,
              top.value >= (ordered.dropFirst().first?.value ?? 0)*2 else { return (nil,textured,nil) }
        return (top.key,textured,patch)
    }
}

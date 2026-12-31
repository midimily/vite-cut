import Foundation
import CryptoKit

extension LocalRead.Still: Equatable {
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.seconds == rhs.seconds && lhs.brightness == rhs.brightness && lhs.contrast == rhs.contrast &&
        lhs.faces == rhs.faces && lhs.jpeg == rhs.jpeg
    }
}

/// Half-open source intervals on the 30 fps editing grid. A photo has no source PTS.
struct StoryMoment: Codable, Identifiable, Equatable {
    let id: String
    let sourceID: String
    let kind: String
    let start, end: Int
    let still: LocalRead.Still?
    let speech: [Range<Int>]
    var fingerprint: String = ""
    // For VFR holds, still.seconds is the requested viewing instant within this
    // moment. The displayed picture may have started earlier, even before start.
    var atUs: Int? = nil
    var untilUs: Int? = nil
    var pts: [Int]? = nil
    var motif: String? = nil
    var tone: String? = nil
    var lightPatch: String? = nil
    var hasAudio: Bool? = nil
    var capacity: Int { end - start }

    // Derived local hints can vary across OS versions. Source identity, timing
    // and the actual evidence determine equality, as in the original index.
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.sourceID == rhs.sourceID && lhs.kind == rhs.kind &&
        lhs.start == rhs.start && lhs.end == rhs.end && lhs.still == rhs.still &&
        lhs.speech == rhs.speech && lhs.fingerprint == rhs.fingerprint &&
        lhs.atUs == rhs.atUs && lhs.untilUs == rhs.untilUs && lhs.pts == rhs.pts
    }
}

struct StoryIndex {
    private static let day = 86400 * 30
    private static let minimum = 30
    private static let perSource = 6

    /// Preserve the short pauses within one utterance. The compiler uses the same
    /// outward rounding and gap rule when checking a proposed trim.
    static func speech(_ read: LocalRead, capacity: Int) throws -> [Range<Int>] {
        guard (0...day).contains(capacity), read.speech.count <= 100_000 else {
            throw CutError("语音分析区间超出范围。")
        }
        var spans = [Range<Int>]()
        for pair in read.speech {
            guard pair.count == 2, pair[0] >= 0, pair[1] > pair[0], pair[1] <= 86401 else {
                throw CutError("语音时间无效，请重新读取素材。")
            }
            let first = Int((pair[0] * 30).rounded(.down))
            let last = min(capacity, Int((pair[1] * 30).rounded(.up)))
            if first < last { spans.append(first..<last) }
        }
        var result = [Range<Int>]()
        for span in spans.sorted(by: { $0.lowerBound < $1.lowerBound }) {
            if let last = result.last, span.lowerBound <= last.upperBound + 21 {
                result[result.count-1] = last.lowerBound..<max(last.upperBound,span.upperBound)
            } else { result.append(span) }
        }
        return result
    }

    private static func identity(_ source: Source, _ read: LocalRead, _ range: Range<Int>) -> String {
        let key = "\(source.id.utf8.count):\(source.id):\(read.fingerprint):\(range.lowerBound):\(range.upperBound)"
        return "m-" + SHA256.hash(data: Data(key.utf8)).prefix(16).map { String(format:"%02x",$0) }.joined()
    }

    private struct Window {
        let range: Range<Int>
        let anchor: Int
        let protected: [Range<Int>]
    }

    private static func windows(_ source: Source, _ read: LocalRead) throws -> [Window] {
        guard let seconds = source.duration, seconds.isFinite, (0...86400).contains(seconds),
              read.cuts.count <= 100_000 else { throw CutError("无法核对视频时长或镜头数量。") }
        let capacity = Int((seconds * 30 + 0.00001).rounded(.down))
        guard capacity > 0 else { return [] }
        guard source.hasAudio != true || read.heard else {
            throw CutError("未能分析视频原声，无法保护对白。请重新读取素材。")
        }
        let voice = try speech(read,capacity:capacity)
        // Scout stores shot intervals in source seconds. Merge short shots and
        // cuts inside a protected phrase, keeping the original edges for sampling.
        let cuts = Set(read.cuts.compactMap { pair -> Int? in
            guard pair.count == 2, pair[0] > 0, pair[0] < seconds, pair[1] > pair[0] else { return nil }
            let frame = Int((pair[0] * 30).rounded())
            return frame > 0 && frame < capacity ? frame : nil
        }).sorted()
        var safe = [Int]()
        var v = 0
        for frame in cuts {
            while v < voice.count && voice[v].upperBound <= frame { v += 1 }
            if v < voice.count && voice[v].lowerBound < frame { continue }
            if frame - (safe.last ?? 0) >= minimum && capacity - frame >= minimum { safe.append(frame) }
        }
        safe.append(capacity)

        // Split long shots around six seconds, moving a blocked boundary to a
        // phrase edge. Leave a continuous monologue intact if no such edge fits.
        var ranges = [Range<Int>]()
        var from = 0
        v = 0
        for end in safe {
            while end - from > 240 {
                let target = from + (end - from) / max(2, (end - from + 90) / 180)
                while v < voice.count && voice[v].upperBound <= target { v += 1 }
                var next = target
                if v < voice.count && voice[v].lowerBound < target {
                    let phrase = voice[v]
                    let choices = [phrase.lowerBound,phrase.upperBound].filter {
                        $0 - from >= minimum && end - $0 >= minimum
                    }
                    guard let point = choices.min(by: { abs($0-target) < abs($1-target) }) else { break }
                    next = point
                }
                ranges.append(from..<next)
                from = next
            }
            ranges.append(from..<end)
            from = end
        }
        // One bounded batch per source. Cover the whole reel and retain at least
        // one spoken passage when an evenly distributed sample would miss all.
        if ranges.count > perSource {
            var indices = (0..<perSource).map { $0 * (ranges.count - 1) / (perSource - 1) }
            if let first = voice.first, !indices.contains(where: { i in voice.contains(where: ranges[i].overlaps) }),
               let spoken = ranges.firstIndex(where: { $0.contains(first.lowerBound) }),
               let slot = indices.indices.min(by: { abs(indices[$0]-spoken) < abs(indices[$1]-spoken) }) {
                indices[slot] = spoken
            }
            ranges = indices.map { ranges[$0] }
        }
        return ranges.map { range in
            // A phrase can span multiple shots. Show the middle of the widest
            // constituent shot, breaking ties toward the middle of the phrase.
            let edges = [range.lowerBound] + cuts.filter { $0 > range.lowerBound && $0 < range.upperBound } + [range.upperBound]
            let middle = range.lowerBound + range.count / 2
            var anchor = middle, width = 0
            for (a,b) in zip(edges,edges.dropFirst()) {
                let center = a + (b-a) / 2
                if b-a > width || (b-a == width && abs(center-middle) < abs(anchor-middle)) {
                    width = b-a
                    anchor = center
                }
            }
            return Window(range:range,anchor:anchor,protected:voice.filter(range.overlaps))
        }
    }

    static func build(sources: [Source], reads: [String: LocalRead], resources: URL,
                      progress: @escaping @MainActor (Int, Int) -> Void) async throws -> [StoryMoment] {
        let inputs = sources.filter { $0.kind == "image" || $0.kind == "video" }
        let media = DiveMedia(analysis:resources.appendingPathComponent("analysis"))
        let visuals = StoryVisual()
        var result = [StoryMoment]()
        var seen = Set<String>()
        try Task.checkCancellation()
        for (i,source) in inputs.enumerated() {
            try Task.checkCancellation()
            guard !source.id.isEmpty, seen.insert(source.id).inserted, let read = reads[source.id] else {
                throw CutError("素材编号或读取结果不完整，请重新审片。")
            }
            let first = result.count
            if source.kind == "image" {
                guard try await Scout.fingerprint(source.url) == read.fingerprint else { throw DiveMedia.Failure.changed }
                guard read.stills.count == 1, let still = read.stills.first, still.seconds == 0,
                      !still.jpeg.isEmpty, still.jpeg.count < 512_000 else { throw DiveMedia.Failure.evidence }
                result.append(StoryMoment(id:identity(source,read,0..<150),sourceID:source.id,kind:source.kind,
                                          start:0,end:150,still:still,speech:[],fingerprint:read.fingerprint))
            } else {
                let picks = try windows(source,read)
                if !picks.isEmpty {
                    let times = picks.map { ($0.anchor * 1_000_000 + 15) / 30 }
                    let pictures = try await media.pictures(file:source.url,atUs:times,expectedFingerprint:read.fingerprint)
                    guard pictures.count == picks.count else { throw DiveMedia.Failure.evidence }
                    for (pick,picture) in zip(picks,pictures) {
                        try Task.checkCancellation()
                        guard picture.atUs <= picture.requestedUs, picture.requestedUs < picture.untilUs else {
                            throw DiveMedia.Failure.evidence
                        }
                        let still = try Scout.frame(.init(jpeg:picture.jpeg,time:Double(pick.anchor)/30))
                        guard still.jpeg.count < 512_000 else { throw DiveMedia.Failure.evidence }
                        result.append(StoryMoment(id:identity(source,read,pick.range),sourceID:source.id,kind:source.kind,
                            start:pick.range.lowerBound,end:pick.range.upperBound,still:still,speech:pick.protected,
                            fingerprint:read.fingerprint,atUs:picture.atUs,untilUs:picture.untilUs,pts:picture.pts))
                    }
                }
            }
            for index in first..<result.count {
                try Task.checkCancellation()
                result[index].hasAudio = source.hasAudio
                if let jpeg = result[index].still?.jpeg {
                    let hint = await visuals.inspect(jpeg)
                    result[index].motif = hint.motif
                    result[index].tone = hint.tone
                    result[index].lightPatch = hint.patch
                }
            }
            await progress(i+1,inputs.count)
        }
        try Task.checkCancellation()
        return result
    }
}

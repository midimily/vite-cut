import Foundation

/// Pure planning checks. Source paths are labels and are never opened.
enum StoryPlanChecks {
    private static func check(_ value: Bool, _ id: String) throws {
        guard value else { throw CutError("StoryPlanChecks.\(id)") }
    }

    private static func rejects(_ id: String, _ action: () throws -> Void) throws {
        do { try action() } catch is CutError { return }
        throw CutError("StoryPlanChecks.accepted.\(id)")
    }

    private static func source(_ id: String, _ kind: String, _ seconds: Int) throws -> Source {
        let item: [String: Any] = ["id": id, "path": "/fixture/" + id, "kind": kind, "name": id,
                                   "duration": seconds, "hasAudio": kind != "image"]
        return try JSONDecoder().decode(Source.self, from: JSONSerialization.data(withJSONObject: item))
    }

    private static func writing(_ opening: StoryMoment, _ spoken: StoryMoment, _ photo: StoryMoment) throws {
        var blue = opening, table = photo
        blue.tone = "蓝色"
        blue.hasAudio = false
        table.motif = "餐桌"
        table.tone = "橙色"
        let inputs = [blue, spoken, table]
        try check(blue == opening && table == photo, "localHintsPreserveIdentity")
        func complete(_ option: StoryOption) throws {
            try StoryPlan.validate(option, moments:inputs)
            guard let draft = option.draft else { throw CutError("StoryPlanChecks.missingDraft") }
            func present(_ value: String) -> Bool { !value.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty }
            try check([draft.subject, draft.question, draft.synopsis, draft.approach, draft.ending, draft.check]
                .allSatisfy(present) && draft.synopsis != option.summary, "completeDraft")
            for beat in option.beats {
                guard let scene = beat.scene else { throw CutError("StoryPlanChecks.missingScene") }
                try check([scene.picture, scene.sound, beat.purpose].allSatisfy(present) &&
                          scene.picture != scene.sound, "twoColumnScene")
            }
        }
        let choices = StoryPlan.local(moments:inputs)
        for choice in choices { try complete(choice) }
        guard let story = choices.first(where:{ $0.beats.map(\.momentID) == inputs.map(\.id) }) else {
            throw CutError("StoryPlanChecks.sequenceMissing")
        }
        try check(story.beats[0].scene?.picture.contains("蓝色") == true &&
                  story.beats[2].scene?.picture.contains("餐桌") == true &&
                  story.beats[2].scene?.picture.contains("橙色") == true, "sceneEvidence")
        let soundNotes = Set(story.beats.compactMap { $0.scene?.sound })
        try check(soundNotes.count == 3, "distinguishSilentVoiceAndPhoto")
        let encoded = try JSONEncoder().encode(story)
        try check(try JSONDecoder().decode(StoryOption.self,from:encoded) == story, "writingRoundTrip")
        for single in inputs {
            let options = StoryPlan.local(moments:[single])
            guard let only = options.first else { throw CutError("StoryPlanChecks.missingSingle") }
            try complete(only)
            try check(options.count == 1 && only.beats.map(\.id) == [single.id], "oneScene")
            let text = String(decoding:try JSONEncoder().encode(only),as:UTF8.self)
            // A voice interval by itself does not establish any verbatim dialogue.
            try check(!["：“", "：「", "说“", "说「", "第 2 场"].contains(where:text.contains), "inventedDialogue")
        }
        // A literal 0.6.0 record has neither draft nor scene nor revision keys.
        let oldJSON = #"{"id":"sequence","title":"旧故事","summary":"一个片段","beats":[{"momentID":"A1","title":"片段","purpose":"开场"}]}"#
        let old = try JSONDecoder().decode(StoryOption.self,from:Data(oldJSON.utf8))
        try StoryPlan.validate(old,moments:inputs)
        try check(old.draft == nil && old.revision == nil && old.beats.first?.scene == nil, "legacyDraft")
        func invalid(_ name: String, _ change: (inout StoryOption) -> Void) throws {
            var edited = story
            change(&edited)
            try rejects(name) { try StoryPlan.validate(edited,moments:inputs) }
        }
        try invalid("noSynopsis") { $0.draft?.synopsis = "  " }
        try invalid("noQuestion") { $0.draft?.question = "" }
        try invalid("noEnding") { $0.draft?.ending = "" }
        try invalid("noCheck") { $0.draft?.check = "" }
        try invalid("noScene") { $0.beats[1].scene = nil }
        try invalid("noPicture") { $0.beats[0].scene?.picture = "" }
        try invalid("noSound") { $0.beats[2].scene?.sound = " " }
        try invalid("multiline") { $0.beats[0].scene?.sound = "一句\n另一句" }
        try invalid("oversized") { $0.draft?.synopsis = String(repeating:"文",count:601) }
        try invalid("orphanScenes") { $0.draft = nil }
    }

    static func run() throws {
        func shot(_ id: String, _ source: String, _ frames: Range<Int>, _ anchor: Int,
                  voice: [Range<Int>] = []) -> StoryMoment {
            let still = LocalRead.Still(seconds: Double(anchor)/30, jpeg: Data(), brightness: 110, contrast: 40, faces: nil)
            return StoryMoment(id: id, sourceID: source, kind: source == "P" ? "image" : "video",
                               start: frames.lowerBound, end: frames.upperBound, still: still, speech: voice,
                               fingerprint: source)
        }
        let opening = shot("A1", "A", 0..<360, 20)
        let spoken = shot("B1", "B", 120..<480, 165, voice: [141..<270])
        var ending = shot("A2", "A", 420..<780, 571)
        ending.atUs = 13_000_000 // A VFR held picture starts before the in-point.
        ending.untilUs = 20_000_000
        let photo = shot("P1", "P", 0..<150, 0)
        try writing(opening,spoken,photo)
        let moments = [opening, spoken, ending, photo]
        func beat(_ m: StoryMoment) -> StoryBeat { StoryBeat(momentID: m.id, title: "片段", purpose: "保留画面") }
        func story(_ items: [StoryMoment]) -> StoryOption {
            StoryOption(id: "story", title: "前后对照", summary: "选用原片画面", beats: items.map(beat))
        }
        let option = story([opening, spoken, ending])
        let local = StoryPlan.local(moments: moments)
        try check(local.count == 3 && StoryPlan.local(moments: moments) == local, "directions")
        try check(Set(local.map { Set($0.beats.map(\.momentID)) }).count == local.count, "distinctSelections")
        try check(StoryPlan.local(moments: [photo]).count == 1 && StoryPlan.local(moments: []).isEmpty, "smallLibrary")
        for proposal in local { try StoryPlan.validate(proposal, moments: moments) }
        let many = (0..<15).map { shot("item\($0)", "A", $0*60..<($0+1)*60, $0*60+10) }
        let wide = StoryPlan.local(moments: many)
        try check(wide.first?.beats.count == 6 && wide.first?.beats.last?.id == many.last?.id, "coversTail")
        let custom = try StoryPlan.replacing(option, at: 2, with: beat(photo), moments: moments)
        try check(custom.beats.map(\.id) == ["A1", "B1", "P1"] && option.beats.last?.id == "A2", "replaceCopy")
        try rejects("voiceRemoval") { _ = try StoryPlan.replacing(option, at: 1, with: beat(photo), moments: moments) }
        try rejects("duplicate") { _ = try StoryPlan.replacing(option, at: 0, with: beat(ending), moments: moments) }
        try rejects("reversed") { try StoryPlan.validate(story([ending, spoken, opening]), moments: moments) }
        let crossing = shot("AX", "A", 359..<420, 360)
        try rejects("overlap") { try StoryPlan.validate(story([opening, crossing]), moments: moments + [crossing]) }
        try rejects("empty") { try StoryPlan.validate(story([]), moments: moments) }
        try rejects("tooMany") { try StoryPlan.validate(story(many), moments: many) }
        try rejects("outOfScope") { try StoryPlan.validate(option, moments: [opening]) }
        try rejects("ambiguousID") { try StoryPlan.validate(option, moments: moments + [opening]) }

        let sources = try [source("A", "video", 30), source("B", "video", 16), source("P", "image", 0),
                           source("S1", "audio", 20), source("S2", "audio", 1), source("S3", "audio", 10)]
        var reads = [String: LocalRead]()
        for s in sources { reads[s.id] = LocalRead(fingerprint: s.id, heard: true) }
        reads["B"]?.speech = [[5, 8.9]]
        reads["S1"]?.speech = [[13, 16]]
        reads["S3"]?.speech = [[0, 4]]
        func plan(_ seconds: Int, shorter: Bool = false, use: StoryOption? = nil) throws -> StoryPlan {
            try StoryPlan.compile(option: use ?? option, moments: moments, sources: sources, reads: reads,
                                  seconds: seconds, shorterIntro: shorter)
        }
        let normal = try plan(15), fast = try plan(15, shorter: true)
        try check(normal.segments.map(\.sourceID) == ["A", "B", "A", "S1", "S2"], "twoTracks")
        try check(normal.segments.map(\.length) == [150, 150, 150, 390, 30], "safeAudio")
        try check(normal.segments.map(\.start) == [0, 150, 300, 0, 390], "starts")
        try check(fast.segments.map(\.length) == [90, 210, 150, 390, 30], "shorterIntro")
        try check(normal.duration == fast.duration && normal.segments.dropFirst(2) == fast.segments.dropFirst(2),
                  "stableEnding")
        let restored = try JSONDecoder().decode(StoryPlan.self, from: JSONEncoder().encode(fast))
        try check(restored == fast, "roundTrip")
        #if !STORY_PLAN_CHECKS
        // The full app-linked suite also verifies trial receipts. The standalone
        // planner executable deliberately has no dependency on StorySession.
        let bounds = try Dictionary(uniqueKeysWithValues: moments.prefix(3).map { ($0.id, try StoryTrial.Bounds($0)) })
        let draft = UUID(), original = UUID()
        let current = URL(fileURLWithPath: "/fixture/").appendingPathComponent(draft.uuidString)
        let clips = normal.segments.enumerated().map { i, p in
            Clip(id: "c\(i)", media: p.sourceID, track: p.isAudio ? "sound" : "picture",
                 kind: p.isAudio ? "audio" : "video", start: Double(p.start)/30, sourceStart: Double(p.offset)/30,
                 duration: Double(p.length)/30, end: Double(p.start+p.length)/30,
                 muted: nil, volume: p.isAudio ? 0.35 : nil)
        }
        let snapshot = Snapshot(project: .init(width: 1080, height: 1920, fps: 30),
                                timeline: .init(id: "timeline", tracks: [], clips: clips), media: sources,
                                canUndo: false, canRedo: false)
        func receipt(_ next: StoryPlan) -> StoryTrial {
            StoryTrial(selection: .init(option: option, author: "本机整理"), plan: normal, faster: next,
                       original: original, previous: nil, compact: false,
                       hashes: ["A":"A", "B":"B", "S1":"S1", "S2":"S2"], clips: clips, draft: draft, bounds: bounds)
        }
        let trial = try JSONDecoder().decode(StoryTrial.self, from: JSONEncoder().encode(receipt(fast)))
        let recipe = try StoryRecipe(trial, snapshot: snapshot, current: current)
        try check(recipe.plan == fast && recipe.inputs.count == 4, "retimeReceipt")
        try rejects("differentDraft") {
            _ = try StoryRecipe(trial, snapshot: snapshot, current: current.appendingPathComponent(original.uuidString))
        }
        func forged(_ i: Int, offset: Int? = nil, source: String? = nil, length: Int? = nil) -> StoryTrial {
            var parts = fast.segments
            let old = parts[i]
            parts[i] = StorySegment(momentID: old.momentID, sourceID: source ?? old.sourceID, start: old.start,
                                    offset: offset ?? old.offset, length: length ?? old.length)
            return receipt(StoryPlan(segments: parts, duration: fast.duration, warnings: []))
        }
        try check(!forged(0, offset: 40).matches(snapshot), "protectOpeningEvidence")
        try check(!forged(1, offset: 145).matches(snapshot), "protectSpokenRange")
        try check(!forged(2, source: "B").matches(snapshot), "sourceSwap")
        try check(!forged(3, length: 389).matches(snapshot), "audioChange")
        try check(!forged(0, offset: Int.max).matches(snapshot), "invalidOffset")
        try check(!receipt(normal).matches(snapshot), "unchangedIntro")
        #endif
        for seconds in 7...40 {
            let p = try plan(seconds)
            try check(p.duration == min(seconds*30, 1080), "duration")
            var cursor = 0
            for (part, m) in zip(p.segments, moments.prefix(3)) {
                let end = part.offset + part.length
                try check(part.momentID == m.id && part.start == cursor && m.start <= part.offset && end <= m.end,
                          "bounds")
                try check(m.speech.allSatisfy { part.offset <= $0.lowerBound && $0.upperBound <= end }, "wholeVoice")
                if let still = m.still {
                    try check((part.offset..<end).contains(Int((still.seconds*30).rounded())), "evidenceFrame")
                }
                cursor += part.length
            }
            try check(cursor == p.duration, "contiguous")
            var sound = 0
            for part in p.segments where part.isAudio {
                try check(part.start == sound && part.length > 0 && part.offset == 0, "audioStarts")
                sound += part.length
            }
            try check(sound <= cursor, "audioEnd")
        }
        let still = try plan(30, use: story([photo]))
        try check(still.duration == 150 && still.warnings.contains(where: { $0.contains("30 秒") }), "photoCap")
        try rejects("shortTarget") { _ = try plan(6) }
        try rejects("shortIntro") { _ = try plan(7, shorter: true) }
        try rejects("fullCapacity") { _ = try plan(36, shorter: true) }
        try rejects("durationOverflow") { _ = try plan(Int.max) }
        reads["A"]?.speech = [[11, 13]]
        try rejects("voiceAcrossBoundary") { _ = try plan(15) }
        reads["A"] = LocalRead(fingerprint: "different")
        try rejects("staleSource") { _ = try plan(15) }
    }
}

#if STORY_PLAN_CHECKS || STORY_TRIAL_CHECKS
@main enum RunStoryPlanChecks {
    static func main() throws {
        try StoryPlanChecks.run()
        print(#"{"status":"passed"}"#)
    }
}
#endif

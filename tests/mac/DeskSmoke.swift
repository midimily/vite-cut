import SwiftUI
import AVFoundation

private final class GroupStub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        precondition(request.url?.absoluteString == "https://api.openai.com/v1/responses")
        let items: [[String:Any]] = [3,1,2,4].map { i in
            ["id":i, "observation":"合成样本 \(i)", "reason":"测试取舍 \(i)", "check":"", "use": i != 2]
        }
        let answer = try! JSONSerialization.data(withJSONObject:["summary":"离线测试", "items":items])
        let body:[String:Any] = ["status":"completed", "model":"stub", "output":[
            ["type":"reasoning"],["type":"message","content":[["type":"output_text","text":String(decoding:answer,as:UTF8.self)]]]
        ]]
        let response = HTTPURLResponse(url:request.url!,statusCode:200,httpVersion:nil,headerFields:nil)!
        client!.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
        client!.urlProtocol(self,didLoad:try! JSONSerialization.data(withJSONObject:body))
        client!.urlProtocolDidFinishLoading(self)
    }
}

@main @MainActor struct DeskSmoke {
    static func main() async {
        do { try await check() }
        catch {
            FileHandle.standardError.write(Data("试剪验收失败 \(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
    static func check() async throws {
        _ = NSApplication.shared
        let args = CommandLine.arguments
        let dir = URL(fileURLWithPath:args[1],isDirectory:true)
        let resources = URL(fileURLWithPath:args[2],isDirectory:true)
        let scout = Scout(resources:resources)
        let cards = try ModelCards.read(resources.appendingPathComponent("model-cards.json"))
        let account = ModelAccount(directory:ModelDirectory(folder:dir,bundled:cards),saved:false)
        let editor = Editor(library:dir.appendingPathComponent(UUID().uuidString),
                            executable:resources.appendingPathComponent("engine/bin/vite-cut-engine"),
                            account:account,diveResources:resources)
        editor.playback.player.isMuted = true
        func wait() async throws {
            let deadline = ContinuousClock.now + .seconds(60)
            while editor.isBusy {
                guard ContinuousClock.now < deadline else { throw CutError("等待导演台任务超时。") }
                try await Task.sleep(for:.milliseconds(50))
            }
            if let error = editor.problem ?? editor.playback.errorMessage { throw CutError(error) }
        }
        func render(_ name:String, width:CGFloat = 1200, height:CGFloat = 750,
                    during: (@MainActor () async throws -> Void)? = nil) async throws {
            let bounds = CGRect(x:0,y:0,width:width,height:height)
            let host = NSHostingView(rootView:Studio(editor:editor).preferredColorScheme(.dark))
            let window = NSWindow(contentRect:bounds,styleMask:.borderless,backing:.buffered,defer:false)
            window.appearance = NSAppearance(named:.darkAqua)
            window.isReleasedWhenClosed = false
            window.contentView = host
            host.frame = bounds
            defer { window.close() }
            window.display()
            try await during?()
            try await Task.sleep(for:.milliseconds(650))
            host.layoutSubtreeIfNeeded()
            let rep = host.bitmapImageRepForCachingDisplay(in:host.bounds)!
            host.cacheDisplay(in:host.bounds,to:rep)
            try rep.representation(using:.png,properties:[:])!.write(to:dir.appendingPathComponent(name+".png"))
        }
        try await render("welcome")
        editor.add(["still.png","a.mp4","b.mp4","bed.wav"].map { dir.appendingPathComponent($0) })
        try await wait()
        let original = editor.draft!.root
        let initial = editor.state!
        let session = DirectorSession(folder:original,snapshot:initial,scout:scout)
        editor.board = session
        precondition(session.chosen.count == 4 && editor.showDirector)
        session.choose([])
        precondition(!session.complete && session.chosen.isEmpty)
        session.choose(Set(initial.media.map(\.id)))
        try await render("scope")
        session.brief.seconds = 15
        session.scan()
        await session.task?.value
        if !session.complete { throw CutError("本机分析未完成 \(session.errors)") }
        for source in session.chosen {
            let result = session.reads[source.id]!
            if !result.warnings.isEmpty { throw CutError(result.warnings.joined()) }
            if source.kind == "video" {
                precondition(!result.cuts.isEmpty && result.stills.count == 3 && result.heard)
            }
        }
        let plan = session.assembly
        precondition(plan.pictures.count == 3 && plan.duration == 450 && plan.sound[0].length == 450)
        let video = plan.pictures.first { $0.source.kind == "video" }!
        var measured = video.local
        let still = measured.stills[0]
        measured.stills = [.init(seconds:6,jpeg:still.jpeg,brightness:100,contrast:32,faces:0)]
        measured.cuts = []
        measured.speech = [[3,5]]
        var adjusted = PaperCut(source:video.source,index:1,local:measured,vote:nil,manual:false,use:true,length:150)
        adjusted.chooseWindow()
        precondition(adjusted.offset == 90 && adjusted.timingEvidence.contains("减少对白截断") && adjusted.warning.isEmpty)
        precondition(measured.reusable(for:video.source,withWords:false))
        measured.speech = [[3]]
        precondition(!measured.reusable(for:video.source,withWords:false))
        try await render("board")
        try await render("compact",width:910,height:610)
        let options = ModelRouter(cards:cards,account:nil).options(for:.vision)
        var reads = session.reads
        reads[session.chosen.last!.id]?.transcript = "PRIVATE_WORDS"
        func make(_ rich:Bool) throws -> GroupPacket {
            try GroupPacket(sources:session.chosen,reads:reads,goal:"保留关键动作",seconds:15,format:"9:16",
                shareWords:rich,profile:rich ? .professional:.economy,options:options)
        }
        let packet = try make(false)
        precondition(packet.entries.count == 4 && packet.count == 3 && packet.estimate <= packet.limit)
        let request = try packet.request(key:"testing")
        let json = String(decoding:request.httpBody!,as:UTF8.self)
        for term in ["a.mp4","still.png","bed.wav","PRIVATE_WORDS","audio/wav","/Users/"] { precondition(!json.contains(term)) }
        let rich = try make(true)
        precondition(rich.count == 7 && rich.entries.last!.facts.contains("PRIVATE_WORDS"))
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GroupStub.self]
        let answer = try await packet.send(key:"testing",configuration:config)
        let proposed = Assembly(sources:session.chosen,reads:reads,seconds:15,group:answer,changes:Adjustment())
        precondition(proposed.pictures.map(\.index) == [3,1] && proposed.sound.count == 1)
        try session.integrate(answer)
        precondition(session.assembly.pictures.map(\.index) == [3,1])
        let second = plan.rows[1].id
        precondition(CutPosition.difference(session.comparison?.layout?[second],session.assembly.layout[second]) == "改为略过")
        try await render("decision")
        let archived = DirectorSession(folder:original,snapshot:initial,scout:scout)
        archived.scan()
        await archived.task?.value
        precondition(archived.group?.model == "stub")
        precondition(archived.comparison?.layout == plan.layout)
        archived.brief.goal = "换一个叙事角度"
        archived.choose([second])
        precondition(archived.group == nil && archived.canRestore && archived.comparison?.group?.model == "stub")
        archived.restoreReference()
        await archived.task?.value
        precondition(archived.assembly.layout == proposed.layout && archived.chosen.count == 4 && archived.group?.model == "stub")
        archived.restoreReference()
        await archived.task?.value
        precondition(archived.chosen.map(\.id) == [second] && archived.group == nil)
        print("变更要求、范围、逐项对照、重开与往返恢复通过")
        session.localOnly()
        let duplicate = GroupDecision(summary:"覆盖不完整",items:Array(repeating:answer.decision.items[0],count:4))
        do { try duplicate.validate(count:4); preconditionFailure() } catch {}
        session.move(plan.rows[2].id,-1)
        session.mark(plan.rows[1],false)
        precondition(session.assembly.pictures.count == 2)
        session.brief.goal = "换个开头"
        precondition(!session.changes.modified && session.assembly.pictures.count == 3)
        session.move(plan.rows[2].id,-1)
        session.mark(plan.rows[1],false)
        let targets = session.assembly
        let reopened = DirectorSession(folder:original,snapshot:initial,scout:scout)
        precondition(reopened.canResume)
        reopened.scan()
        await reopened.task?.value
        precondition(reopened.assembly.rows.map(\.id) == targets.rows.map(\.id) && reopened.assembly.pictures.count == 2)
        // Observe the transition in one mounted Studio. A second window opened
        // only after playback would miss accidental pauses on workspace change.
        try await render("trial-playback") {
            editor.toggleDive()
            editor.dive.switchMode(.edit)
            guard editor.canPreviewWithDive, editor.dive.mode == .edit else {
                throw CutError("原稿未进入 Dive 副本编辑模式。")
            }
            let originalEpoch = editor.dive.epoch
            editor.tryCut(previewWithDive:true)
            try await wait()
            precondition(!editor.showDirector && editor.draft?.root != original && editor.parentDraft != nil)
            precondition(editor.state!.duration == 15 && editor.state!.visualClips.count == 2)
            precondition(editor.trial?.rows.count == 4 && editor.trial?.rows.filter { $0.clipID != nil }.count == 3)
            let joinFrame = Int((editor.state!.visualClips[1].start * 30).rounded())
            guard editor.playback.isPlaying, editor.dive.epoch > originalEpoch, editor.dive.playbackReport == nil else {
                throw CutError("试剪副本没有自动开始新的播放观察。")
            }
            let deadline = ContinuousClock.now + .seconds(35)
            while true {
                if let error = editor.playback.errorMessage { throw CutError(error) }
                guard editor.canPreviewWithDive, editor.playback.player.isMuted,
                      editor.dive.mode == .read, !editor.dive.mic.active, editor.dive.proposal == nil else {
                    throw CutError("试剪副本未保持静音、关闭麦克风和只看模式。")
                }
                if !editor.playback.isPlaying { break }
                guard ContinuousClock.now < deadline else { throw CutError("试剪播放未能在限定时间内结束。") }
                try await Task.sleep(for:.milliseconds(50))
            }
            guard editor.playback.time == 15, let report = editor.dive.playbackReport,
                  report.title == "试剪播放完成", report.start == 0, report.end == 15,
                  (1...450).contains(report.frames), report.clipCount == 2, report.jumpFrame == joinFrame,
                  report.detail.contains("静图") else {
                throw CutError("试剪回看缺少完整播放报告或首处衔接位置不符。")
            }
            print("Dive 自动回看 15 秒试剪通过，观察 \(report.frames) 帧，首处衔接在第 \(joinFrame) 帧")
        }
        if editor.showDive { editor.toggleDive() }
        editor.seek(0)
        precondition(!editor.showDive && editor.dive.capture.source == nil && editor.playback.time == 0)
        try await render("timeline")
        if args.contains("--export") {
            try await editor.draft!.export(to:dir.appendingPathComponent("trial.mp4")) { _ in }
        }
        editor.open(editor.parentDraft!,director:true)
        try await wait()
        precondition(editor.state!.clips == initial.clips)
        if let movie = args.firstIndex(of:"--speech") {
            let speech = URL(fileURLWithPath:args[movie+1])
            let sample = try await editor.draft!.add([speech])
            let source = sample.media.first { $0.url == speech }!
            let read = try await scout.read(source,folder:original,transcribe:true)
            if read.transcript.isEmpty { throw CutError("语音转写为空 \(read.warnings)") }
            print("本机语音检测与中文转写通过")
        }
        await editor.draft?.close()
        print("导演台界面、全组覆盖与外发范围、手调、重开、试剪及原稿保护通过")
    }
}

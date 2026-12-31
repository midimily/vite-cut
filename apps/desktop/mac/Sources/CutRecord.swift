import SwiftUI

// Freeze the visible reasons with this trial, independently of later briefs,
// edited timelines, revoked keys or a deleted parent. No samples or credentials.
struct CutRecord: Codable {
    struct Row: Codable, Identifiable {
        let id: Int
        let name: String
        let audio: Bool
        let local: String
        let model: GroupDecision.Vote?
        let result: String
        let flag: String
        let start: Int?
        let length: Int
        let offset: Int
        let clipID: String?
    }
    let created: Date
    let goal: String
    let seconds: Int
    let model: String?
    let summary: String?
    let rows: [Row]

    @MainActor init(board: DirectorSession, snapshot:Snapshot) {
        created = Date()
        goal = board.brief.goal
        seconds = board.brief.seconds
        model = board.group?.model
        summary = board.group?.decision.summary
        var clips = (snapshot.visualClips + snapshot.audioClips).makeIterator()
        rows = board.assembly.rows.map { item in
            let flag = (item.local.warnings + [item.warning,item.vote?.check ?? ""]).filter { !$0.isEmpty }.joined(separator:" · ")
            let note = board.brief.notes[item.id].flatMap { $0.isEmpty ? nil : "备注 · " + $0 }
            let evidence = [item.local.evidence,note].compactMap { $0 }.joined(separator:"\n")
            let detail = [item.decision,item.timingEvidence].filter { !$0.isEmpty }.joined(separator:"。")
            return Row(id:item.index,name:item.source.name,audio:item.audio,local:evidence,model:item.vote,
                       result:detail,flag:flag,start:item.use ? item.start:nil,length:item.length,offset:item.offset,
                       clipID:item.use ? clips.next()?.id:nil)
        }
    }
    static let file = "trial-record-v1.json"
}

struct TrialReport: View {
    @ObservedObject var editor: Editor
    let record: CutRecord
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment:.leading,spacing:15) {
            HStack {
                Text("试剪记录").font(.title2.bold())
                Text(record.created.formatted(date:.abbreviated,time:.shortened)).foregroundStyle(.secondary)
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            HStack {
                Text(record.model ?? "本机组接").foregroundStyle(Color.pale)
                Text("目标 \(record.seconds) 秒 · \(record.rows.count) 项素材").foregroundStyle(.secondary)
                Spacer()
                if let parent = editor.parentDraft {
                    Button("返回导演台修改") { dismiss(); editor.open(parent,director:true) }
                }
            }
            ScrollView {
                VStack(alignment:.leading,spacing:12) {
                    if !record.goal.isEmpty { Text(verbatim:"创作要求 · " + record.goal) }
                    if let summary = record.summary { Text(verbatim:"全组判断 · " + summary) }
                    ForEach(record.rows) { row in
                        VStack(alignment:.leading,spacing:7) {
                            HStack {
                                Text(String(format:"M%02d",row.id)).foregroundStyle(Color.pale)
                                Text(verbatim:row.name).lineLimit(1).truncationMode(.middle)
                                Spacer()
                                if let start = row.start {
                                    if let clip = editor.clips.first(where:{ $0.id == row.clipID }) {
                                        Button("定位片段") {
                                            dismiss()
                                            editor.seek(clip.start,audio:row.audio)
                                        }
                                    }
                                    Text(timecode(Double(start)/30)).monospacedDigit()
                                } else { Text("未采用").foregroundStyle(.secondary) }
                            }.fontWeight(.medium)
                            Text(verbatim:"本地 · " + row.local).foregroundStyle(.secondary)
                            if let vote = row.model {
                                Text(verbatim:"模型 · " + vote.observation + "  " + vote.reason)
                            }
                            Text(verbatim:"决定 · " + row.result + (row.start == nil ? "" :
                                String(format:"\n原片 %.2f – %.2f 秒", Double(row.offset)/30,Double(row.offset + row.length)/30)))
                            if !row.flag.isEmpty { Text(verbatim:row.flag).foregroundStyle(.orange) }
                        }.font(.callout).frame(maxWidth:.infinity,alignment:.leading)
                            .padding(14).background(Color.white.opacity(0.045),in:RoundedRectangle(cornerRadius:10))
                    }
                }.textSelection(.enabled)
            }
            Text("记录保留生成时的决定。手动剪辑后的时间以当前时间线为准。")
                .font(.caption).foregroundStyle(.secondary)
        }.padding(20).frame(width:630,height:554).background(Color.panel).preferredColorScheme(.dark)
    }
}

import SwiftUI

@MainActor
final class ApplicationDelegate: NSObject, NSApplicationDelegate {
    weak var editor: Editor?
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let editor, editor.isBusy || editor.directing else { return .terminateNow }
        NSSound.beep()
        return .terminateCancel
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

@main
struct ViteCut: App {
    private static let diveBuild = Bundle.main.object(forInfoDictionaryKey:"ViteDiveDevelopment") as? Bool == true
    private static let storyBuild = Bundle.main.object(forInfoDictionaryKey:"ViteStoryBuild") as? Bool == true
    @StateObject private var editor = Editor(library:URL.applicationSupportDirectory.appendingPathComponent(
        ViteCut.storyBuild ? "vite-cut/StoryDrafts" : ViteCut.diveBuild ? "vite-cut/DiveDrafts" : "vite-cut/Drafts"))
    @NSApplicationDelegateAdaptor(ApplicationDelegate.self) private var delegate
    var body: some Scene {
        Window("vite-cut", id: "studio") {
            Studio(editor: editor)
                .onAppear { delegate.editor = editor }
                .preferredColorScheme(.dark)
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)
        .defaultSize(width: 1230, height: 784)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("模型设置…") { editor.settings = true }.keyboardShortcut(",")
                    .disabled(editor.isBusy || editor.analysis != nil)
            }
            CommandGroup(replacing: .newItem) {
                if editor.diveEnabled {
                    Button(editor.storyEnabled ? "暂停播放观察" : "暂停 Dive") { editor.dive.pause() }.keyboardShortcut(".", modifiers:[.command,.shift])
                        .disabled(!editor.showDive)
                }
                Button("新建草稿") { editor.home() }.keyboardShortcut("n")
                    .disabled(editor.isBusy || editor.state == nil)
                Button("导入素材…") { editor.chooseMedia() }.keyboardShortcut("i").disabled(editor.isBusy)
                Button("打开导演草稿副本…") { editor.openDirectorDraft() }.keyboardShortcut("o")
                    .disabled(editor.isBusy || editor.analysis != nil)
                Menu("打开草稿") {
                    ForEach(editor.recent) { item in
                        Button(item.title) { editor.open(item) }.disabled(item.id.path == editor.draft?.root.path)
                    }
                }.disabled(editor.recent.isEmpty || editor.isBusy)
                Divider()
                Button("导出 MP4…") { editor.exportVideo() }.keyboardShortcut("e")
                    .disabled(!editor.exportAllowed || editor.clips.isEmpty || editor.isBusy)
            }
            CommandGroup(replacing: .undoRedo) {
                Button("撤销") { editor.edit(.undo) }.keyboardShortcut("z")
                    .disabled(!editor.manualEditingAllowed || editor.isBusy || editor.state?.canUndo != true)
                Button("重做") { editor.edit(.redo) }.keyboardShortcut("z", modifiers: [.command, .shift])
                    .disabled(!editor.manualEditingAllowed || editor.isBusy || editor.state?.canRedo != true)
            }
        }
    }
}

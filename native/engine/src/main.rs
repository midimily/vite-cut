//! vite-cut's stdio media process. Its only child mode is an export worker.
//! See upstreams.lock.json for the pinned Concat API and worker contracts.

use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use concat_api::{Api, AppDirs};
use concat_host::export_apart;
use concat_mcp::Headless;
use concat_render::WgpuCompositor;
use serde_json::json;

// The host supplies a fresh working directory. Never inherit the MCP backend's
// default (the user's entire home) if its write root is missing or ambiguous.
fn work_root() -> io::Result<PathBuf> {
    let roots = env::var_os("CONCAT_MCP_ROOTS").unwrap_or_default();
    let mut paths = env::split_paths(&roots);
    let root = paths.next().unwrap_or_default();
    if !root.is_absolute() || paths.next().is_some() {
        return Err(io::Error::other(
            "set CONCAT_MCP_ROOTS to one absolute directory",
        ));
    }
    let root = root.canonicalize()?;
    if root.parent().is_none() || root != env::current_dir()?.canonicalize()? {
        return Err(io::Error::other(
            "the write root must be the dedicated working directory",
        ));
    }
    Ok(root)
}

fn child(parent: &Path, name: &str) -> io::Result<PathBuf> {
    let dir = parent.join(name);
    match fs::create_dir(&dir) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    if !dir.is_dir() || dir.canonicalize()? != dir {
        return Err(io::Error::other(format!(
            "expected an unlinked directory: {}",
            dir.display()
        )));
    }
    Ok(dir)
}

fn isolated_dirs(root: &Path, program: &Path) -> io::Result<AppDirs> {
    // The upstream export job calls AppDirs::locate() itself, including
    // when spawning a worker fails and the API falls back in-process.
    if program.with_file_name("portable").try_exists()? {
        return Err(io::Error::other(
            "portable beside the executable would redirect worker data",
        ));
    }
    let home = child(root, ".home")?;
    let check_home = |key: &str| -> io::Result<()> {
        let path = PathBuf::from(env::var_os(key).unwrap_or_default());
        if !path.is_absolute() || !path.canonicalize()?.starts_with(&home) {
            return Err(io::Error::other(format!(
                "{key} must be inside {}",
                home.display()
            )));
        }
        Ok(())
    };
    check_home("HOME")?;
    #[cfg(windows)]
    for name in ["APPDATA", "LOCALAPPDATA"] {
        check_home(name)?;
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    for name in ["XDG_CONFIG_HOME", "XDG_DATA_HOME"] {
        if env::var_os(name).is_some() {
            check_home(name)?;
        }
    }
    let state = child(root, ".vite-cut")?;
    Ok(AppDirs {
        config: child(&state, "config")?,
        data: child(&state, "data")?,
    })
}

// The headless API opens devices lazily. Its initial capabilities do not
// establish whether the machine can render effects or export a frame.
fn probe_renderer() {
    let report = match WgpuCompositor::new() {
        Some(compositor) => {
            let info = compositor.adapter_info();
            json!({
                "available": true,
                "adapter": info.name,
                "backend": format!("{:?}", info.backend),
                "software": compositor.on_software_adapter(),
            })
        }
        None => json!({
            "available": false, "adapter": null, "backend": null, "software": null,
        }),
    };
    println!("{report}");
}

fn run() -> io::Result<ExitCode> {
    let mut args = env::args_os().skip(1);
    let flag = args.next().unwrap_or_default();
    let mode = args.next();
    let worker = flag == concat_worker::FLAG && mode.as_deref() == Some(OsStr::new("export"));
    let mcp = flag == "--mcp" && mode.as_deref() == Some(OsStr::new("headless"));
    if flag == "--version" && mode.is_none() {
        println!("vite-cut-engine {}", env!("CARGO_PKG_VERSION"));
        return Ok(ExitCode::SUCCESS);
    }
    if flag == "--probe-renderer" && mode.is_none() {
        probe_renderer();
        return Ok(ExitCode::SUCCESS);
    }
    if !(mcp || worker) || args.next().is_some() {
        return Err(io::Error::other(
            "usage: vite-cut-engine --mcp headless | --version | --probe-renderer",
        ));
    }

    let root = work_root()?;
    let program = env::current_exe()?;
    let dirs = isolated_dirs(&root, &program)?;
    concat_host::crash::catch();
    let _ = concat_host::logs::open_console(None);
    concat_host::gpu_hang::install(&dirs);
    if worker {
        concat_host::interrupt::ignore();
        let export = concat_worker::entry::<export_apart::Export>();
        let status = concat_worker::serve(&[export], "export");
        return Ok(ExitCode::from(u8::try_from(status).unwrap_or(1)));
    }

    export_apart::serve_from(program);
    let mut api = Api::with_dirs(dirs, Arc::new(|_| {}));
    api.restrict_writes_to(vec![root]);
    api.add_capability("vite-cut-engine");
    if export_apart::program().is_some() {
        api.add_capability("export-worker");
    }
    let backend = Headless::with_api(api);
    concat_mcp::protocol::serve(BufReader::new(io::stdin()), io::stdout(), Box::new(backend));
    Ok(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
    run().unwrap_or_else(|error| {
        eprintln!("vite-cut-engine: {error}");
        ExitCode::FAILURE
    })
}

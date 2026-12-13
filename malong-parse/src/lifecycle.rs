// malong-parse/src/lifecycle.rs — daemon 生命周期：谁负责让 daemon 退出
//
// 背景（2026-11-24 宿主侧泄漏报告）：启动器（mcp-server.js:166 / parse-client.js:374）以
// detached + unref 拉起 daemon，之后没有任何路径回收它。默认 socket 是每用户共享的，一个用户
// 只有一个，不显；但「每个会话一个 MALONG_SOCKET」的用法（测试 / trial 脚手架）下，一个会话
// 留下一个永久驻留的进程——实测 114 个 / 2816 线程。历次修复（r9 H14 / R22-⑱ / r53）解决的
// 是「重复 spawn」，没解决「spawn 了谁来回收」。
//
// 归属约定（唯一真相在本文件）：
//   · 启动器只负责「按需拉起」，不负责「杀」——它分不清共享 daemon 和私有 daemon，杀错会误伤
//     别的会话的在途请求；
//   · daemon 自己管自己的生命周期：
//       - 私有 socket（设了 MALONG_SOCKET）：随用随起、用完即走。最后一个连接断开后
//         MALONG_PARSE_IDLE_EXIT_SECS（默认 10s）内退出；启动它的进程消失时（Linux：PDEATHSIG）
//         且没有连接在用则立即退出；
//       - 默认 socket（未设 MALONG_SOCKET）：每用户共享的常驻服务，行为与 0.3.39 及以前一致
//        （不空闲退出）；
//       - 显式 MALONG_PARSE_IDLE_EXIT_SECS 对两者都生效，0 = 常驻；
//   · 任何 daemon：自己的 socket 路径被删 / 被别的实例顶替 → 自退，且不删后继者的文件；
//   · 同一路径恒只有一个实例：flock + 试连，连不上才清残留文件，绝不 unlink 活着的 listener。
//
// 0.3.39 及以前的三处缺陷（均已在本机隔离复现）：
//   1. 启动器正常退出 / SIGTERM / SIGKILL 之后，daemon 永久驻留；
//   2. 多实例防线只看 pid 文件——文件丢失或被覆盖时形同虚设；
//   3. 过了 pid 检查就无条件 remove_file + bind，后启动者把先启动者变成不可达孤儿。

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// 私有 socket（设了 MALONG_SOCKET）且未显式配置时的默认空闲退出秒数。
pub const DEFAULT_PRIVATE_IDLE_EXIT_SECS: u64 = 10;
/// 生命周期自检周期：空闲计时到点否、socket 路径还是不是自己的。
pub const TICK: Duration = Duration::from_millis(500);
/// 抢单实例锁的等待窗口：刚被 SIGKILL 的旧实例可能还走在内核退出路径上（flock 到 exit_files 才释放）。
#[cfg_attr(not(unix), allow(dead_code))] // Windows 没有单实例锁
pub const CLAIM_WAIT: Duration = Duration::from_millis(1500);

/// socket 路径的文件系统身份：设备号 + inode + bind 时刻的纳秒 mtime。
///
/// 为什么不能只看 inode：inode 号会被文件系统**立刻复用**——后继实例 unlink 之后马上 bind，拿到的
/// 往往就是同一个号（本机 ext4 上单测实测「顶替」被判成 Own）。加上 mtime 才分得开。
/// 也别拿它去和监听 fd 比：Linux 上 fd 那边是 sockfs 的 inode，与路径的文件系统 inode 不是一回事，
/// 所以基准只能取 bind 成功之后的 stat(path)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(unix), allow(dead_code))] // 只有 Unix 才查 socket 路径
pub struct SocketIdentity {
    dev: u64,
    ino: u64,
    mtime_sec: i64,
    mtime_nsec: i64,
}

#[cfg(unix)]
impl SocketIdentity {
    fn of(meta: &std::fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        SocketIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
            mtime_sec: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
// Windows 没有 socket 路径可查：SocketGone / SocketTakenOver 在那里不会被构造
#[cfg_attr(not(unix), allow(dead_code))]
pub enum ExitReason {
    /// 启动它的进程已消失，且没有连接在用
    OwnerDead,
    /// 最后一个连接断开后空闲超过阈值
    Idle { idle_secs: u64 },
    /// socket 路径被删 / 所在目录被清——再没人连得进来
    SocketGone,
    /// socket 路径已被别的实例顶替——继续留着就是不可达孤儿
    SocketTakenOver,
}

impl ExitReason {
    pub fn describe(self) -> &'static str {
        match self {
            ExitReason::OwnerDead => "launching process is gone and no connection is in use",
            ExitReason::Idle { .. } => "no connection in use beyond the idle threshold",
            ExitReason::SocketGone => "socket path was removed; no client can reach this instance",
            ExitReason::SocketTakenOver => "socket path is now served by another instance; yielding",
        }
    }
}

impl std::fmt::Display for ExitReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let name = match self {
            ExitReason::OwnerDead => "owner_dead",
            ExitReason::Idle { .. } => "idle",
            ExitReason::SocketGone => "socket_gone",
            ExitReason::SocketTakenOver => "socket_taken_over",
        };
        write!(f, "{}: {}", name, self.describe())
    }
}

/// 解析 MALONG_PARSE_IDLE_EXIT_SECS。
/// - `Some("0")`：关闭（常驻，0.3.39 及以前的行为）；
/// - `Some(n)`：n 秒；
/// - 未设：私有 socket（`socket_overridden`）→ DEFAULT_PRIVATE_IDLE_EXIT_SECS；
///   默认 socket → 0（每用户共享的常驻服务，行为不变）；
/// - 非法值：Err（调用方记 warn 后按未设处理）。
pub fn resolve_idle_exit_secs(socket_overridden: bool, raw: Option<&str>) -> Result<u64, String> {
    let Some(raw) = raw else {
        return Ok(if socket_overridden { DEFAULT_PRIVATE_IDLE_EXIT_SECS } else { 0 });
    };
    raw.trim().parse::<u64>().map_err(|_| raw.to_string())
}

/// daemon 的生命周期状态。决策是纯函数（`decide`），时间由调用方注入——可单测，不依赖真实等待。
pub struct Lifecycle {
    pub idle_exit_secs: u64,
    /// 在用连接数：从 accept 当下起算，到连接处理结束为止
    active: AtomicUsize,
    /// 最近一次「变成没人用」的时刻；进程启动即开始计时
    idle_since: Mutex<Instant>,
    owner_pid: Mutex<Option<u32>>,
    owner_dead: AtomicBool,
    tick: Notify,
}

impl Lifecycle {
    pub fn new(idle_exit_secs: u64, started: Instant) -> Self {
        Lifecycle {
            idle_exit_secs,
            active: AtomicUsize::new(0),
            idle_since: Mutex::new(started),
            owner_pid: Mutex::new(None),
            owner_dead: AtomicBool::new(false),
            tick: Notify::new(),
        }
    }

    /// 随用随退模式（会因空闲 / 启动者消失而退出）
    pub fn is_ephemeral(&self) -> bool {
        self.idle_exit_secs > 0
    }

    pub fn describe(&self) -> String {
        let mode = if self.is_ephemeral() { "ephemeral" } else { "persistent" };
        let owner = self.owner_pid.lock().map(|p| p.map(|pid| pid.to_string()).unwrap_or_else(|| "none".into())).unwrap_or_else(|_| "?".into());
        format!("mode={} idle_exit_secs={} owner_pid={}", mode, self.idle_exit_secs, owner)
    }

    /// 一个在用连接的守卫：创建即 +1，离开作用域 -1；减到 0 的那一刻重置空闲时钟并叫醒主循环。
    /// 守卫必须活到连接处理结束——提前 drop 等于告诉主循环「没人在线」。
    #[must_use = "dropping the guard immediately releases the connection slot"]
    pub fn connection(self: &Arc<Self>) -> ConnectionGuard {
        self.active.fetch_add(1, Ordering::SeqCst);
        ConnectionGuard(self.clone())
    }

    pub fn active_connections(&self) -> usize {
        self.active.load(Ordering::SeqCst)
    }

    // 启动者只在 Linux 上有办法观察（PDEATHSIG）；别的平台这两个方法没人调用
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn set_owner(&self, pid: u32) {
        if let Ok(mut owner) = self.owner_pid.lock() {
            *owner = Some(pid);
        }
    }

    /// 启动它的进程消失了。常驻模式不理会（共享 daemon 的启动者来来去去是常态）。
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn owner_died(&self) {
        if !self.is_ephemeral() {
            return;
        }
        self.owner_dead.store(true, Ordering::SeqCst);
        self.tick.notify_one();
    }

    pub fn is_owner_dead(&self) -> bool {
        self.owner_dead.load(Ordering::SeqCst)
    }

    /// 等状态变化（最后一个连接断开 / 启动者消失）。只是加速：主循环另有周期自检兜底。
    pub async fn changed(&self) {
        self.tick.notified().await
    }

    /// 纯决策：此刻是否该因「空闲 / 启动者已消失」退出。有连接在用就一律不退——
    /// 别的会话可能正在共享这个 socket，启动者的死活与它们无关。
    pub fn decide(&self, now: Instant) -> Option<ExitReason> {
        if !self.is_ephemeral() || self.active.load(Ordering::SeqCst) > 0 {
            return None;
        }
        if self.is_owner_dead() {
            return Some(ExitReason::OwnerDead);
        }
        let idle_for = match self.idle_since.lock() {
            Ok(since) => now.saturating_duration_since(*since),
            Err(_) => return None,
        };
        if idle_for >= Duration::from_secs(self.idle_exit_secs) {
            return Some(ExitReason::Idle { idle_secs: idle_for.as_secs() });
        }
        None
    }

    pub fn health(&self) -> serde_json::Value {
        serde_json::json!({
            "mode": if self.is_ephemeral() { "ephemeral" } else { "persistent" },
            "idle_exit_secs": self.idle_exit_secs,
            "active_connections": self.active_connections(),
            "owner_pid": *self.owner_pid.lock().unwrap_or_else(|e| e.into_inner()),
            "owner_dead": self.is_owner_dead(),
        })
    }
}

pub struct ConnectionGuard(Arc<Lifecycle>);

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let previous = self.0.active.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| Some(n.saturating_sub(1)));
        if previous == Ok(1) {
            if let Ok(mut since) = self.0.idle_since.lock() {
                *since = Instant::now();
            }
            self.0.tick.notify_one();
        }
    }
}

// ── 单实例：锁 + 试连（Unix） ──────────────────────────────────────────────

use std::path::Path;

#[cfg(unix)]
use std::path::PathBuf;

#[cfg(unix)]
#[derive(Debug)]
pub enum LockError {
    /// 另一个 malong-parse 实例持有着锁
    HeldByOther,
    /// 这台文件系统不支持 flock（NFS 等）或锁文件建不出来——调用方降级为只靠试连
    Unsupported(String),
}

/// 对 `{socket}.lock` 取排他锁。锁文件在进程存活期间绝不 unlink：unlink 之后新建的同名文件是
/// 另一个 inode，两个实例会各自「成功」持锁。进程死亡（包括 SIGKILL）时内核自动放锁，没有陈旧锁。
#[cfg(unix)]
pub fn try_lock_instance(lock_path: &Path) -> Result<Option<std::fs::File>, LockError> {
    use std::io::ErrorKind;
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false) // 只借这个文件当锁，从不写：已有的内容原样保留
        .read(true)
        .write(true)
        .mode(0o600)
        .open(lock_path)
        .map_err(|e| LockError::Unsupported(e.to_string()))?;
    loop {
        // SAFETY: fd 来自上面刚打开的 File，整个函数期间有效
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(Some(file));
        }
        let err = std::io::Error::last_os_error();
        match err.kind() {
            ErrorKind::WouldBlock => return Err(LockError::HeldByOther),
            ErrorKind::Interrupted => continue,
            _ => return Err(LockError::Unsupported(err.to_string())),
        }
    }
}

/// 路径上有没有活着的 listener。三态而不是布尔：Blocked 时绝不能当成「没人」去清文件。
#[cfg(unix)]
#[derive(Debug)]
pub enum Listener {
    /// 有进程在服务
    Reachable,
    /// 没人监听：文件不存在 / ECONNREFUSED，或这个路径根本当不了 socket 地址（长过 sun_path）——
    /// 残留文件此时才可以清
    Refused,
    /// 说不清：有东西在那儿但连不上（backlog 打满的僵死实例、别人的 socket、进不去的目录）——不许抢。
    /// 带着 OS 错误，调用方据此决定是「放行到 bind 报真因」还是「拒绝」。
    Blocked(std::io::Error),
}

#[cfg(unix)]
pub async fn probe_listener(socket_path: &Path) -> Listener {
    use std::io::ErrorKind;
    match tokio::time::timeout(Duration::from_millis(500), tokio::net::UnixStream::connect(socket_path)).await {
        Ok(Ok(_stream)) => Listener::Reachable,
        // InvalidInput：路径长过 sun_path，谁都没法在这里监听。放行到 bind，由它报出真正的原因。
        Ok(Err(e)) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused | ErrorKind::InvalidInput) => {
            Listener::Refused
        }
        Ok(Err(e)) => Listener::Blocked(e),
        Err(_elapsed) => Listener::Blocked(std::io::Error::new(
            ErrorKind::TimedOut,
            "connect did not complete within 500ms",
        )),
    }
}

#[cfg(unix)]
fn is_socket_file(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::FileTypeExt;
    meta.file_type().is_socket()
}

#[cfg(unix)]
#[derive(Debug)]
pub enum Claim {
    /// 本进程成为该路径的唯一实例。lock 持有到进程结束（None = 文件系统不支持 flock，已退化为只靠试连）
    Proceed { lock: Option<std::fs::File> },
    /// 已有实例在服务（或持有锁）——调用方正常退出（exit 0），不 bind
    AlreadyRunning(String),
    /// 路径被占着，却不是「已有实例在服务」：看得到一个我们连不上的 socket。不许抢，也不能说成一切正常——
    /// 带着 OS 错误以非零退出（0.3.40 首版把它算进 AlreadyRunning，配置错误被伪装成了 exit 0）
    Blocked(std::io::Error),
}

/// 成为 `socket_path` 的唯一实例；拿不到时说明是「已有实例在服务」还是「路径被占 / 进不去」。
///
/// 顺序：先取锁（串行化并发启动）→ 再试连（覆盖不持锁的旧版本实例和别的进程）→ 都没有才算拿到。
/// 本函数**不删** socket 文件：只有拿到 Proceed 之后，调用方才可以清残留文件。
#[cfg(unix)]
pub async fn claim_socket(socket_path: &Path, wait: Duration) -> Claim {
    let lock_path = PathBuf::from(format!("{}.lock", socket_path.display()));
    let deadline = Instant::now() + wait;
    let lock = loop {
        match try_lock_instance(&lock_path) {
            Ok(lock) => break lock,
            Err(LockError::HeldByOther) => {
                if matches!(probe_listener(socket_path).await, Listener::Reachable) {
                    return Claim::AlreadyRunning(format!("another instance holds {:?} and is serving the socket", lock_path));
                }
                if Instant::now() >= deadline {
                    return Claim::AlreadyRunning(format!("another malong-parse process holds {:?}", lock_path));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(LockError::Unsupported(why)) => {
                tracing::warn!("instance lock {:?} unavailable ({}); relying on the listener probe only", lock_path, why);
                break None;
            }
        }
    };
    match probe_listener(socket_path).await {
        Listener::Reachable => Claim::AlreadyRunning(
            "a listener is already serving this socket path (an older build without the instance lock, or a foreign process)".to_string(),
        ),
        Listener::Refused => Claim::Proceed { lock },
        Listener::Blocked(err) => {
            // 连不上，再看一眼路径上到底有没有东西。只有一个看得见的 socket 文件才值得保护；
            // 其余（目录搜不到 / 父路径是文件 / 是个普通文件）都不可能有人监听：放行到 bind，
            // 由它报出真正的原因并以非零退出——别把配置错误伪装成「已在运行」。
            let nothing_to_steal = match std::fs::symlink_metadata(socket_path) {
                Ok(meta) => !is_socket_file(&meta),
                // 目录搜不到时 bind 同样会失败（连 unlink 都做不了）：放行没有风险
                Err(e) => path_is_gone(&e),
            };
            if nothing_to_steal {
                Claim::Proceed { lock }
            } else {
                Claim::Blocked(err)
            }
        }
    }
}

/// socket 路径当前的文件系统身份；路径不存在时为 None。
#[cfg(unix)]
pub fn path_identity(socket_path: &Path) -> Option<SocketIdentity> {
    // symlink_metadata：路径被换成符号链接也算「不是自己的」，不去追它指向哪
    std::fs::symlink_metadata(socket_path).ok().map(|meta| SocketIdentity::of(&meta))
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SocketPathState {
    /// 路径还是 bind 时那个文件
    Own,
    /// 路径没了 / 所在目录没了——再没人连得进来
    Gone,
    /// 路径上换成了别的文件：后继实例（或别人）接管了，继续留着就是不可达孤儿
    TakenOver,
    /// stat 失败但不是「没了」（资源类瞬时错误）——不下结论，下个周期再看
    Unknown,
}

#[cfg(unix)]
pub fn check_socket_path(socket_path: &Path, own: SocketIdentity) -> SocketPathState {
    match std::fs::symlink_metadata(socket_path) {
        Ok(meta) if SocketIdentity::of(&meta) == own => SocketPathState::Own,
        Ok(_) => SocketPathState::TakenOver,
        Err(e) if path_is_gone(&e) => SocketPathState::Gone,
        Err(_) => SocketPathState::Unknown,
    }
}

/// 路径确实到不了了。NotADirectory / FilesystemLoop 在 std 里还是 unstable（io_error_more），
/// 只能比 errno；PermissionDenied 算在内：目录权限被改到自己都 stat 不了，客户端同样连不进来。
#[cfg(unix)]
fn path_is_gone(e: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied) {
        return true;
    }
    matches!(e.raw_os_error(), Some(libc::ENOTDIR) | Some(libc::ELOOP))
}

/// 退出时只删「自己的」pid 文件。socket 路径被后继者顶替时，同名 pid 文件里写的是别人的 pid——
/// 无条件删会把活着的实例变成无主进程（客户端熔断重启就找不到它了）。
#[cfg_attr(not(unix), allow(dead_code))] // Windows 不落 pid 文件
pub fn remove_pid_file_matching(path: &Path, pid: u32) -> bool {
    let mine = std::fs::read_to_string(path)
        .map(|content| content.trim() == pid.to_string())
        .unwrap_or(false);
    if mine {
        let _ = std::fs::remove_file(path);
    }
    mine
}

// ── 启动者消失检测（Linux：PR_SET_PDEATHSIG） ──────────────────────────────
//
// 为什么是 SIGUSR1 而不是报告建议的 SIGTERM：SIGTERM 的语义是「现在就关」。共享同一个私有 socket
// 的别的会话可能正在用这个 daemon——启动者的死活与它们无关。所以信号只用来「知道启动者没了」，
// 退不退由 decide() 按在用连接数定。
//
// PDEATHSIG 指向「调用 fork/clone 的那个线程」。Node 的 uv_spawn 在主线程 fork，主线程随进程退出
// 而终止，所以启动器无论怎么死（含 kill -9）都会触发；被 setsid（detached）不影响。
// 局限：启动器若用 setsid --fork / nohup 之类「点火即走」的包装，启动者当场就是死的——这种想要
// 常驻的用法应设 MALONG_PARSE_IDLE_EXIT_SECS=0（本模块随之不武装）。

#[cfg(target_os = "linux")]
pub struct OwnerWatch {
    pub owner_pid: u32,
    pub signal: tokio::signal::unix::Signal,
}

#[cfg(target_os = "linux")]
mod pdeathsig {
    use tokio::signal::unix::{SignalKind, signal};
    use tracing::warn;

    // libc 对 Linux gnu/musl 目标没有导出 prctl / PR_SET_PDEATHSIG（只有 android 有），直接走 syscall。
    const PR_SET_PDEATHSIG: libc::c_long = 1;

    pub fn arm() -> Option<super::OwnerWatch> {
        let owner_pid = unsafe { libc::getppid() } as u32;
        // 先装处理器再武装：SIGUSR1 的默认动作是终止进程，顺序反了等于给启动器的退出装一颗地雷。
        // signal() 同步安装 sigaction，之后的信号都会被 tokio 的 signal driver 记下（不必已在 recv）。
        let signal = match signal(SignalKind::user_defined1()) {
            Ok(signal) => signal,
            Err(e) => {
                warn!("cannot watch the launching process (SIGUSR1 handler: {}); idle exit only", e);
                return None;
            }
        };
        // SAFETY: 参数逐个按 c_long 传——glibc 的 syscall() 以 long 读变参，传 c_int 会留下未定义的高 32 位。
        let rc = unsafe {
            libc::syscall(
                libc::SYS_prctl,
                PR_SET_PDEATHSIG,
                libc::SIGUSR1 as libc::c_long,
                0 as libc::c_long,
                0 as libc::c_long,
                0 as libc::c_long,
            )
        };
        if rc != 0 {
            warn!("PR_SET_PDEATHSIG failed (rc={}); idle exit only", rc);
            return None;
        }
        Some(super::OwnerWatch { owner_pid, signal })
    }

    /// 武装之前启动器就已经退出时不会有信号——比对 ppid 自查。
    pub fn owner_already_lost(owner_pid: u32) -> bool {
        (unsafe { libc::getppid() }) as u32 != owner_pid
    }
}

#[cfg(target_os = "linux")]
pub fn arm_parent_death_signal() -> Option<OwnerWatch> {
    pdeathsig::arm()
}

#[cfg(target_os = "linux")]
pub fn owner_already_lost(owner_pid: u32) -> bool {
    pdeathsig::owner_already_lost(owner_pid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn at(start: Instant, secs: u64) -> Instant {
        start + Duration::from_secs(secs)
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("malong-lifecycle-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ── 配置解析 ──

    #[test]
    fn default_socket_stays_persistent_and_private_socket_is_ephemeral() {
        // 默认 socket：不设 env → 常驻（0.3.39 及以前的行为，不能变）
        assert_eq!(resolve_idle_exit_secs(false, None).unwrap(), 0);
        // 私有 socket：不设 env → 默认 10s。泄漏场景（按用例隔离 socket）不该依赖谁记得开开关
        assert_eq!(resolve_idle_exit_secs(true, None).unwrap(), DEFAULT_PRIVATE_IDLE_EXIT_SECS);
    }

    #[test]
    fn explicit_env_overrides_both_modes() {
        assert_eq!(resolve_idle_exit_secs(true, Some("0")).unwrap(), 0, "0 = 常驻");
        assert_eq!(resolve_idle_exit_secs(false, Some("30")).unwrap(), 30, "默认 socket 也能开空闲退出");
        assert_eq!(resolve_idle_exit_secs(true, Some(" 7 ")).unwrap(), 7, "容忍首尾空白");
    }

    #[test]
    fn invalid_env_is_rejected_not_guessed() {
        for bad in ["", "abc", "-1", "1.5", "0x10"] {
            assert!(resolve_idle_exit_secs(true, Some(bad)).is_err(), "{:?} 应判非法", bad);
        }
    }

    // ── 决策（纯函数，时间注入） ──

    #[test]
    fn ephemeral_daemon_exits_after_idle_threshold_with_no_connections() {
        let started = Instant::now();
        let lc = Lifecycle::new(10, started);
        assert!(lc.is_ephemeral());
        assert_eq!(lc.decide(at(started, 0)), None);
        assert_eq!(lc.decide(at(started, 9)), None, "阈值未到不退");
        // 启动即计时：从没人连过也要退（mcp-server 启动时预起的 daemon 从未被用到）
        assert_eq!(lc.decide(at(started, 10)), Some(ExitReason::Idle { idle_secs: 10 }));
    }

    #[test]
    fn persistent_daemon_never_exits_on_idle_or_owner_death() {
        let started = Instant::now();
        let lc = Lifecycle::new(0, started);
        assert!(!lc.is_ephemeral());
        lc.owner_died();
        assert!(!lc.is_owner_dead(), "常驻模式不记启动者死亡——共享 daemon 的启动者来去是常态");
        assert_eq!(lc.decide(at(started, 100_000)), None);
    }

    #[test]
    fn a_connection_in_use_keeps_the_daemon_alive_and_restarts_the_idle_clock() {
        let started = Instant::now() - Duration::from_secs(100); // 早就过了阈值
        let lc = Arc::new(Lifecycle::new(10, started));
        assert_eq!(lc.decide(Instant::now()), Some(ExitReason::Idle { idle_secs: 100 }), "前置：没连接时已到点");
        {
            let _conn = lc.connection();
            let _another = lc.connection();
            assert_eq!(lc.active_connections(), 2);
            assert_eq!(lc.decide(Instant::now() + Duration::from_secs(3600)), None, "有连接在用：过阈值再久也不退");
        }
        assert_eq!(lc.active_connections(), 0);
        // 空闲时钟从最后一个连接断开时重新起算
        assert_eq!(lc.decide(Instant::now() + Duration::from_secs(9)), None);
        // 守卫 drop 用的是真实时钟，比这里的 now() 早几微秒——留 1s 裕量，别让断言卡在阈值上
        assert!(matches!(lc.decide(Instant::now() + Duration::from_secs(11)), Some(ExitReason::Idle { .. })));
    }

    #[test]
    fn owner_death_exits_immediately_but_not_under_a_live_connection() {
        let started = Instant::now();
        let lc = Arc::new(Lifecycle::new(10, started));
        let conn = lc.connection();
        lc.owner_died();
        assert!(lc.is_owner_dead());
        assert_eq!(lc.decide(at(started, 3600)), None, "启动者死了，但别的会话还在用：继续服务");
        drop(conn);
        // 最后一个连接断开即退，不再给空闲宽限
        assert_eq!(lc.decide(Instant::now()), Some(ExitReason::OwnerDead));
    }

    #[test]
    fn owner_death_with_nothing_in_use_exits_without_waiting_for_the_idle_threshold() {
        let started = Instant::now();
        let lc = Lifecycle::new(10, started);
        lc.owner_died();
        assert_eq!(lc.decide(at(started, 0)), Some(ExitReason::OwnerDead));
    }

    #[test]
    fn health_exposes_lifecycle_facts() {
        let started = Instant::now();
        let lc = Lifecycle::new(10, started);
        lc.set_owner(4242);
        let health = lc.health();
        assert_eq!(health["mode"], "ephemeral");
        assert_eq!(health["idle_exit_secs"], 10);
        assert_eq!(health["owner_pid"], 4242);
        assert_eq!(health["owner_dead"], false);
        let persistent = Lifecycle::new(0, started).health();
        assert_eq!(persistent["mode"], "persistent");
        assert_eq!(persistent["owner_pid"], serde_json::Value::Null);
    }

    // ── pid 文件：只删自己的 ──

    #[test]
    fn pid_file_is_removed_only_when_it_names_this_process() {
        let dir = tmp_dir("pid");
        let mine = dir.join("mine.pid");
        let theirs = dir.join("theirs.pid");
        std::fs::write(&mine, format!("{}\n", std::process::id())).unwrap();
        std::fs::write(&theirs, "999999\n").unwrap();
        assert!(remove_pid_file_matching(&mine, std::process::id()));
        assert!(!mine.exists());
        // 后继者的 pid 文件：不是自己的，原样留着
        assert!(!remove_pid_file_matching(&theirs, std::process::id()));
        assert_eq!(std::fs::read_to_string(&theirs).unwrap().trim(), "999999");
        assert!(!remove_pid_file_matching(&dir.join("missing.pid"), 1), "文件不存在：无事发生");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::os::unix::net::UnixListener;

        #[tokio::test]
        async fn probe_distinguishes_live_listener_from_stale_or_missing_path() {
            let dir = tmp_dir("probe");
            let sock = dir.join("s.sock");
            assert!(matches!(probe_listener(&sock).await, Listener::Refused), "路径不存在 = 没人监听");
            let listener = UnixListener::bind(&sock).unwrap();
            assert!(matches!(probe_listener(&sock).await, Listener::Reachable));
            drop(listener); // 残留 socket 文件（daemon 被 kill -9 之后的样子）
            assert!(sock.exists(), "前置：文件还在");
            assert!(matches!(probe_listener(&sock).await, Listener::Refused), "残留文件 = 没人监听");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn claim_yields_to_a_live_listener_and_takes_over_only_stale_files() {
            let dir = tmp_dir("claim");
            let sock = dir.join("s.sock");
            let listener = UnixListener::bind(&sock).unwrap();
            // 有人在服务（哪怕它不持锁——旧版本实例 / 别的进程）：不能抢
            assert!(matches!(claim_socket(&sock, Duration::from_millis(200)).await, Claim::AlreadyRunning(_)));
            assert!(sock.exists(), "活着的 listener 的 socket 文件不许动");
            drop(listener);
            let lock = match claim_socket(&sock, Duration::from_millis(200)).await {
                Claim::Proceed { lock } => lock,
                Claim::AlreadyRunning(why) => panic!("残留文件不该被当成活实例: {}", why),
                Claim::Blocked(err) => panic!("残留文件不该被当成占着路径的 socket: {}", err),
            };
            assert!(lock.is_some(), "拿到 flock");
            // 拿到之后调用方才能清残留文件并重新 bind
            let _ = std::fs::remove_file(&sock);
            let rebound = UnixListener::bind(&sock).unwrap();
            assert!(path_identity(&sock).is_some());
            drop(rebound);
            drop(lock);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn a_regular_file_in_the_way_is_not_mistaken_for_a_listener() {
            let dir = tmp_dir("regular");
            let sock = dir.join("s.sock");
            std::fs::write(&sock, b"junk").unwrap();
            // Linux 上 connect 普通文件报 ECONNREFUSED；macOS 报 ENOTSOCK → Unknown。普通文件不可能是 listener
            match probe_listener(&sock).await {
                Listener::Refused => {}
                // macOS 报 ENOTSOCK → Blocked：但普通文件不是 socket，不可能是 listener
                state => assert!(matches!(state, Listener::Blocked(_)), "普通文件上不该连得上: {:?}", state),
            }
            assert!(matches!(claim_socket(&sock, Duration::from_millis(100)).await, Claim::Proceed { .. }), "挡路的普通文件可以清");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn instance_lock_is_exclusive_and_has_no_stale_state() {
            let dir = tmp_dir("lock");
            let lock_path = dir.join("s.sock.lock");
            let first = try_lock_instance(&lock_path).unwrap();
            assert!(first.is_some());
            // 同一进程里再开一次也是另一个 open file description：同样被挡住
            assert!(matches!(try_lock_instance(&lock_path), Err(LockError::HeldByOther)));
            drop(first);
            assert!(lock_path.exists(), "锁文件不随放锁删除——unlink 会让后面的 flock 各锁各的 inode");
            assert!(try_lock_instance(&lock_path).unwrap().is_some(), "持有者退出后可重新取锁（无陈旧锁）");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn lock_in_an_unwritable_place_is_unsupported_not_held() {
            // 目录不存在：建不出锁文件 → Unsupported（调用方降级为只靠试连），不能误报「已被持有」
            let missing = std::env::temp_dir().join("malong-lifecycle-no-such-dir").join("x.lock");
            assert!(matches!(try_lock_instance(&missing), Err(LockError::Unsupported(_))));
        }

        // ── 配置错误就是配置错误（2026-11-25 自查回归）──
        // 0.3.40 首版把下面这些路径归成「说不清、不许抢」，daemon 以 exit 0 报 already running；
        // 而真正的报错只在 main 返回 Err 时才走 stderr、才进得了 parse-stderr.log——错误信息整条丢失。

        #[tokio::test]
        async fn a_path_too_long_to_bind_is_not_mistaken_for_a_listener() {
            let dir = tmp_dir("toolong");
            // 长过 sun_path（108 字节）：谁都没法在这里监听 → 放行到 bind，由它报出真正的原因
            let sock = dir.join("l".repeat(150)).join("s.sock");
            assert!(matches!(probe_listener(&sock).await, Listener::Refused), "当不了 socket 地址 = 没人监听");
            assert!(matches!(claim_socket(&sock, Duration::from_millis(100)).await, Claim::Proceed { .. }));
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn an_unusable_location_is_not_mistaken_for_a_live_listener() {
            use std::os::unix::fs::PermissionsExt;
            let dir = tmp_dir("unusable");
            // 父路径是普通文件
            std::fs::write(dir.join("afile"), b"x").unwrap();
            let nested = dir.join("afile").join("s.sock");
            assert!(
                matches!(claim_socket(&nested, Duration::from_millis(100)).await, Claim::Proceed { .. }),
                "父路径是文件：不可能有人监听，放行到 bind 让它报 Not a directory"
            );
            // 目录搜不到（非 root）：bind 同样会失败，放行没有风险
            let locked = dir.join("locked");
            std::fs::create_dir(&locked).unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
            let inside = locked.join("s.sock");
            let claim = claim_socket(&inside, Duration::from_millis(100)).await;
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert!(matches!(claim, Claim::Proceed { .. }), "进不去的目录：不是「已有实例在服务」: {:?}", claim);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[tokio::test]
        async fn a_socket_we_cannot_connect_to_is_never_stolen() {
            use std::os::unix::fs::PermissionsExt;
            let dir = tmp_dir("foreign");
            let sock = dir.join("s.sock");
            let listener = UnixListener::bind(&sock).unwrap();
            // 连接 unix socket 要对 socket 文件有写权限：收回写权限 = 「看得到、连不上」
            std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o000)).unwrap();
            let claim = claim_socket(&sock, Duration::from_millis(100)).await;
            std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o700)).unwrap();
            if unsafe { libc::getuid() } == 0 {
                assert!(matches!(claim, Claim::AlreadyRunning(_)), "root 不受文件权限约束：连得上 = 已有人在服务");
            } else {
                assert!(
                    matches!(claim, Claim::Blocked(_)),
                    "看得到却连不上的 socket：不许抢，也不能说成 already running: {:?}",
                    claim
                );
            }
            assert!(sock.exists(), "socket 文件没被 unlink");
            drop(listener);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn an_identity_is_more_than_an_inode_number() {
            // 文件系统会立刻复用 inode 号（本机实测：后继实例拿到的就是同一个号），光比 inode 会把顶替判成 Own
            let bound = SocketIdentity { dev: 1, ino: 7, mtime_sec: 5_000_000_000, mtime_nsec: 1 };
            let same_inode_new_file = SocketIdentity { mtime_nsec: 2, ..bound };
            let renumbered = SocketIdentity { ino: 8, ..bound };
            assert_ne!(bound, same_inode_new_file, "同 inode 号、不同 mtime = 不是同一个文件");
            assert_ne!(bound, renumbered, "不同 inode 号 = 不是同一个文件");
            assert_eq!(bound, bound);
        }

        #[test]
        fn socket_path_state_tracks_removal_and_takeover() {
            let dir = tmp_dir("path");
            let sock = dir.join("s.sock");
            let listener = UnixListener::bind(&sock).unwrap();
            let own = path_identity(&sock).expect("bind 之后路径身份可得");
            assert_eq!(check_socket_path(&sock, own), SocketPathState::Own);
            // 路径被顶替：后继实例在同一路径重新 bind（inode 变了）
            drop(listener);
            let _ = std::fs::remove_file(&sock);
            let successor = UnixListener::bind(&sock).unwrap();
            assert_eq!(check_socket_path(&sock, own), SocketPathState::TakenOver, "不可达孤儿必须让位");
            drop(successor);
            // 路径被删（rm socket）
            let _ = std::fs::remove_file(&sock);
            assert_eq!(check_socket_path(&sock, own), SocketPathState::Gone);
            // 路径被换成普通文件：也是顶替
            std::fs::write(&sock, b"not a socket").unwrap();
            assert_eq!(check_socket_path(&sock, own), SocketPathState::TakenOver);
            // 所在目录整个没了（rm -rf）：ENOTDIR 也算没了
            let _ = std::fs::remove_file(&sock);
            let _ = std::fs::remove_dir(&dir);
            std::fs::write(&dir, b"now a file").unwrap();
            assert_eq!(check_socket_path(&sock, own), SocketPathState::Gone);
            let _ = std::fs::remove_file(&dir);
        }
    }

    #[cfg(target_os = "linux")]
    mod linux {
        use super::*;

        #[tokio::test]
        async fn parent_death_signal_arms_and_is_caught_not_fatal() {
            let mut watch = arm_parent_death_signal().expect("Linux 上 PDEATHSIG 应可武装");
            assert!(watch.owner_pid > 0);
            // 测试进程的父进程（cargo / 测试 runner）此刻还活着
            assert!(!owner_already_lost(watch.owner_pid));
            // 武装过就不该被 SIGUSR1 的默认动作（终止进程）杀死：给自己发一个，应由 signal 处理器接住
            unsafe { libc::kill(libc::getpid(), libc::SIGUSR1) };
            let received = tokio::time::timeout(Duration::from_secs(3), watch.signal.recv()).await;
            assert!(matches!(received, Ok(Some(()))), "SIGUSR1 应被接住而不是终止进程");
        }
    }
}

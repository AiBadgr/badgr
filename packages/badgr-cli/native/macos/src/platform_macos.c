/*
 * macOS platform layer. Uses only system libraries: libproc, Mach host APIs,
 * sysctl and libdispatch. No AppKit, no Objective-C, no network.
 * Foreground app and notifications use short-lived system tools
 * (lsappinfo, osascript) only when an intervention or warning needs them.
 */
#include "platform.h"
#include <dispatch/dispatch.h>
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/proc.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

typedef struct {
    uint64_t idle_prev, total_prev;
    double self_prev_cpu, self_prev_wall;
    mach_timebase_info_data_t tb;
    uint64_t ncpu;
} plat;

static plat P;

static double mono(void) { return (double)clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1e9; }

static void reap(pid_t pid) {
    dispatch_source_t s = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, (uintptr_t)pid, DISPATCH_PROC_EXIT,
                                                 dispatch_get_main_queue());
    if (!s) { int st; waitpid(pid, &st, WNOHANG); return; }
    dispatch_source_set_event_handler(s, ^{ int st; waitpid(pid, &st, 0); dispatch_source_cancel(s); });
    dispatch_source_set_cancel_handler(s, ^{ dispatch_release(s); });
    dispatch_resume(s);
}

/* Runs argv with a hard timeout, optionally capturing stdout. Returns exit status or -1. */
static int run_capture(char *const argv[], char *out, size_t outlen, int timeout_ms) {
    int fds[2] = {-1, -1};
    if (pipe(fds) != 0) return -1;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, fds[1], 1);
    posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", 1, 0);
    pid_t pid;
    int rc = posix_spawn(&pid, argv[0], &fa, NULL, argv, environ);
    posix_spawn_file_actions_destroy(&fa);
    close(fds[1]);
    if (rc != 0) { close(fds[0]); return -1; }
    size_t used = 0;
    if (out && outlen) out[0] = 0;
    struct pollfd pfd = { fds[0], POLLIN, 0 };
    while (poll(&pfd, 1, timeout_ms) > 0) {
        char buf[256];
        ssize_t n = read(fds[0], buf, sizeof buf);
        if (n <= 0) break;
        if (out && used + (size_t)n < outlen) { memcpy(out + used, buf, (size_t)n); used += (size_t)n; out[used] = 0; }
    }
    close(fds[0]);
    int st = 0;
    if (waitpid(pid, &st, WNOHANG) == 0) {
        kill(pid, SIGKILL);       /* our own short-lived helper, never a user process */
        waitpid(pid, &st, 0);
        return -1;
    }
    return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

static uint64_t sysctl_u64(const char *name) {
    uint64_t v = 0; size_t len = sizeof v;
    if (sysctlbyname(name, &v, &len, NULL, 0) != 0) return 0;
    return v;
}

static int p_sample(void *c, bc_sample *s) {
    s->now = mono();

    host_cpu_load_info_data_t cl; mach_msg_type_number_t cn = HOST_CPU_LOAD_INFO_COUNT;
    if (host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, (host_info_t)&cl, &cn) == KERN_SUCCESS) {
        uint64_t idle = cl.cpu_ticks[CPU_STATE_IDLE], total = 0;
        for (int i = 0; i < CPU_STATE_MAX; i++) total += cl.cpu_ticks[i];
        if (P.total_prev && total > P.total_prev)
            s->cpu_pct = 100.0 * (1.0 - (double)(idle - P.idle_prev) / (double)(total - P.total_prev));
        P.idle_prev = idle; P.total_prev = total;
    }

    /* Native memory pressure level: 1 normal, 2 warning, 4 critical */
    int lvl = 1; size_t ll = sizeof lvl;
    sysctlbyname("kern.memorystatus_vm_pressure_level", &lvl, &ll, NULL, 0);
    s->mem_level = lvl >= 4 ? BC_MEM_CRIT : lvl >= 2 ? BC_MEM_WARN : BC_MEM_NORMAL;

    s->ram_total = sysctl_u64("hw.memsize");
    vm_statistics64_data_t vm; mach_msg_type_number_t vn = HOST_VM_INFO64_COUNT;
    vm_size_t page = 0; host_page_size(mach_host_self(), &page);
    if (host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&vm, &vn) == KERN_SUCCESS)
        s->ram_used = ((uint64_t)vm.active_count + vm.wire_count + vm.compressor_page_count) * page;

    struct xsw_usage sw; size_t sl = sizeof sw;
    if (sysctlbyname("vm.swapusage", &sw, &sl, NULL, 0) == 0) s->swap_used = sw.xsu_used;

    struct statfs fs;
    if (statfs("/System/Volumes/Data", &fs) == 0 || statfs("/", &fs) == 0) s->disk_free = (uint64_t)fs.f_bavail * fs.f_bsize;

    struct rusage ru; getrusage(RUSAGE_SELF, &ru);
    double cpu = ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6 + ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6;
    if (P.self_prev_wall > 0 && s->now > P.self_prev_wall) s->self_cpu_pct = 100.0 * (cpu - P.self_prev_cpu) / (s->now - P.self_prev_wall);
    P.self_prev_cpu = cpu; P.self_prev_wall = s->now;
    struct proc_taskinfo ti;
    if (proc_pidinfo(getpid(), PROC_PIDTASKINFO, 0, &ti, sizeof ti) == (int)sizeof ti) s->self_rss = ti.pti_resident_size;
    return 0;
}

static int fill(int pid, bc_proc *o, uint64_t *cpu_ns) {
    struct proc_bsdinfo b;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &b, sizeof b) != (int)sizeof b) return -1;
    memset(o, 0, sizeof *o);
    o->pid = pid; o->ppid = (int)b.pbi_ppid; o->uid = b.pbi_uid;
    o->start_sec = (int64_t)b.pbi_start_tvsec; o->start_usec = (int64_t)b.pbi_start_tvusec;
    o->nice = b.pbi_nice; o->stopped = (b.pbi_status == SSTOP);
    snprintf(o->name, sizeof o->name, "%s", b.pbi_name[0] ? b.pbi_name : b.pbi_comm);
    proc_pidpath(pid, o->path, sizeof o->path);
    struct proc_taskinfo ti;
    if (proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &ti, sizeof ti) == (int)sizeof ti) {
        o->rss = ti.pti_resident_size;
        if (cpu_ns) *cpu_ns = (ti.pti_total_user + ti.pti_total_system) * P.tb.numer / P.tb.denom;
    }
    if (strcasestr(o->name, "badgr") || strcasestr(o->path, "badgr")) o->badgr = 1;
    if (!o->badgr && !strncmp(o->name, "python", 6)) { /* Match the private and supplier worker script paths. */
        int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
        static char args[16384]; size_t len = sizeof args;
        if (sysctl(mib, 3, args, &len, NULL, 0) == 0 &&
            (memmem(args, len, "node_worker.py", 14) ||
             memmem(args, len, "worker/agent.py", 15))) o->badgr = 1;
    }
    return 0;
}

static int p_get(void *c, int pid, bc_proc *o) { return fill(pid, o, NULL); }

static int p_list(void *c, bc_proc *out, int max) {
    static pid_t pids[BC_MAX_PROCS];
    static uint64_t cpu1[BC_MAX_PROCS];
    int bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, sizeof pids);
    int n = bytes > 0 ? bytes / (int)sizeof(pid_t) : 0, k = 0;
    if (n > max) n = max;
    double t0 = mono();
    for (int i = 0; i < n && k < max; i++) {
        if (pids[i] <= 0) continue;
        if (fill(pids[i], &out[k], &cpu1[k]) == 0) k++;
    }
    usleep(500000); /* bounded two-sample window for per process CPU */
    double dt = mono() - t0;
    for (int i = 0; i < k; i++) {
        uint64_t c2 = 0; bc_proc tmp;
        if (fill(out[i].pid, &tmp, &c2) == 0 && c2 >= cpu1[i] && dt > 0)
            out[i].cpu_pct = 100.0 * (double)(c2 - cpu1[i]) / 1e9 / dt;
    }
    return k;
}

static int p_foreground(void *c) {
    char out[256], asn[128];
    char *a1[] = { "/usr/bin/lsappinfo", "front", NULL };
    if (run_capture(a1, out, sizeof out, 2000) != 0) return -1;
    char *nl = strchr(out, '\n'); if (nl) *nl = 0;
    snprintf(asn, sizeof asn, "%s", out);
    if (!asn[0] || strlen(asn) > 100) return -1;
    char *a2[] = { "/usr/bin/lsappinfo", "info", "-only", "pid", asn, NULL };
    if (run_capture(a2, out, sizeof out, 2000) != 0) return -1;
    char *eq = strchr(out, '=');
    if (!eq) return -1;
    int pid = atoi(eq + 1);
    return pid > 0 ? pid : -1;
}

static int p_suspend(void *c, int pid) { return kill(pid, SIGSTOP); }
static int p_resume(void *c, int pid) { return kill(pid, SIGCONT); }
static int p_nice(void *c, int pid, int n) { return setpriority(PRIO_PROCESS, (id_t)pid, n); }
static int p_term(void *c, int pid) { return kill(pid, SIGTERM); }

static int p_restart(void *c, const char *cmd) {
    char buf[BC_CMD_LEN]; char *argv[16]; int n = 0;
    snprintf(buf, sizeof buf, "%s", cmd);
    for (char *t = strtok(buf, " \t"); t && n < 15; t = strtok(NULL, " \t")) argv[n++] = t;
    argv[n] = NULL;
    if (n == 0) return -1;
    pid_t pid;
    if (posix_spawnp(&pid, argv[0], NULL, NULL, argv, environ) != 0) return -1;
    reap(pid);
    return 0;
}

static int p_count(void *c, const char *name) {
    static pid_t pids[BC_MAX_PROCS];
    int bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, sizeof pids), cnt = 0;
    int n = bytes > 0 ? bytes / (int)sizeof(pid_t) : 0;
    for (int i = 0; i < n; i++) {
        bc_proc p;
        if (pids[i] > 0 && fill(pids[i], &p, NULL) == 0 && p.uid == getuid() && !strcasecmp(p.name, name)) cnt++;
    }
    return cnt;
}

static void p_notify(void *c, const char *title, const char *body) {
    char t[160], b[400], script[640];
    size_t i, j;
    for (i = 0, j = 0; title[i] && j < sizeof t - 1; i++) if (title[i] != '"' && title[i] != '\\') t[j++] = title[i];
    t[j] = 0;
    for (i = 0, j = 0; body[i] && j < sizeof b - 1; i++) if (body[i] != '"' && body[i] != '\\') b[j++] = body[i];
    b[j] = 0;
    snprintf(script, sizeof script, "display notification \"%s\" with title \"%s\"", b, t);
    char *argv[] = { "/usr/bin/osascript", "-e", script, NULL };
    pid_t pid;
    if (posix_spawn(&pid, argv[0], NULL, NULL, argv, environ) == 0) reap(pid);
}

int bc_platform_init(bc_ops *ops) {
    memset(&P, 0, sizeof P);
    mach_timebase_info(&P.tb);
    if (P.tb.denom == 0) { P.tb.numer = 1; P.tb.denom = 1; }
    ops->ctx = NULL;
    ops->sample = p_sample; ops->list_procs = p_list; ops->get_proc = p_get; ops->foreground_pid = p_foreground;
    ops->suspend = p_suspend; ops->resume = p_resume; ops->set_nice = p_nice; ops->terminate = p_term;
    ops->run_restart = p_restart; ops->count_by_name = p_count; ops->notify = p_notify;
    return 0;
}

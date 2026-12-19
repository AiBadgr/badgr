/* Portable tests for the protection engine, run against a fake platform. */
#include "../src/connect.h"
#include <assert.h>
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAXP 64
typedef struct {
    double now, cpu;
    int mem;
    uint64_t disk, swap, swap_step;
    bc_proc p[MAXP]; int n;
    int fg;
    int suspend_calls, resume_calls, term_calls, restart_calls, notify_calls, nice_calls;
    int suspend_works, nice_works;
    char last_restart[BC_CMD_LEN];
    int running_after_restart;
} fake;

static fake F;
static char DIR_[256];

static int f_sample(void *c, bc_sample *s) {
    s->now = F.now; s->cpu_pct = F.cpu; s->mem_level = F.mem; s->disk_free = F.disk;
    s->ram_total = 16ULL << 30; s->ram_used = 8ULL << 30; s->swap_used = F.swap; return 0;
}
static int f_list(void *c, bc_proc *o, int max) { memcpy(o, F.p, sizeof(bc_proc) * F.n); return F.n; }
static bc_proc *find(int pid) { for (int i = 0; i < F.n; i++) if (F.p[i].pid == pid) return &F.p[i]; return NULL; }
static int f_get(void *c, int pid, bc_proc *o) { bc_proc *p = find(pid); if (!p) return -1; *o = *p; return 0; }
static int f_fg(void *c) { return F.fg; }
static int f_susp(void *c, int pid) { F.suspend_calls++; bc_proc *p = find(pid); if (p && F.suspend_works) p->stopped = 1; return 0; }
static int f_res(void *c, int pid) { F.resume_calls++; bc_proc *p = find(pid); if (p) p->stopped = 0; return 0; }
static int f_nice(void *c, int pid, int n) { F.nice_calls++; bc_proc *p = find(pid); if (p && (F.nice_works || n > p->nice)) p->nice = n; return 0; }
static int f_term(void *c, int pid) {
    F.term_calls++;
    for (int i = 0; i < F.n; i++) if (F.p[i].pid == pid) { F.p[i] = F.p[--F.n]; break; }
    return 0;
}
static int f_restart(void *c, const char *cmd) { F.restart_calls++; snprintf(F.last_restart, sizeof F.last_restart, "%s", cmd); return 0; }
static int f_count(void *c, const char *name) { return F.running_after_restart; }
static void f_notify(void *c, const char *t, const char *b) { F.notify_calls++; }

static bc_ops OPS = { NULL, f_sample, f_list, f_get, f_fg, f_susp, f_res, f_nice, f_term, f_restart, f_count, f_notify };

static void add(int pid, int ppid, const char *name, const char *path, double cpu, uint64_t rss_mb) {
    bc_proc *p = &F.p[F.n++];
    memset(p, 0, sizeof *p);
    p->pid = pid; p->ppid = ppid; p->uid = getuid(); p->start_sec = 1000 + pid; p->start_usec = pid;
    snprintf(p->name, sizeof p->name, "%s", name); snprintf(p->path, sizeof p->path, "%s", path);
    p->cpu_pct = cpu; p->rss = rss_mb << 20; p->nice = 0;
}

static void reset(const char *cfgtext, bc_engine *e) {
    memset(&F, 0, sizeof F);
    F.now = 1000; F.cpu = 10; F.disk = 100ULL << 30; F.fg = 100; F.suspend_works = 1; F.nice_works = 1;
    snprintf(DIR_, sizeof DIR_, "/tmp/bc_test_XXXXXX");
    assert(mkdtemp(DIR_));
    bc_config cfg;
    bc_config_defaults(&cfg);
    if (cfgtext) bc_config_parse(&cfg, cfgtext, NULL, 0);
    bc_engine_init(e, DIR_, &OPS, &cfg, getuid(), 4242);
}

static void run(bc_engine *e, double secs, double cpu, int mem) {
    for (double t = 0; t < secs; t += 5) { F.now += 5; F.cpu = cpu; F.mem = mem; F.swap += F.swap_step; bc_engine_tick(e); }
}

static void rmrf(void) { char cmd[300]; snprintf(cmd, sizeof cmd, "rm -rf %s", DIR_); (void)!system(cmd); }

static void world(void) {
    add(100, 1, "Safari", "/Applications/Safari.app/Contents/MacOS/Safari", 40, 800);   /* foreground */
    add(101, 100, "SafariHelper", "/Applications/Safari.app/Contents/MacOS/helper", 90, 300); /* child of fg */
    add(200, 1, "ffmpeg", "/opt/homebrew/bin/ffmpeg", 300, 500);
    add(201, 1, "renderd", "/opt/homebrew/bin/renderd", 200, 400);
    add(300, 1, "WindowServer", "/System/Library/PrivateFrameworks/x/WindowServer", 80, 200);
    add(400, 1, "Xcode", "/Applications/Xcode.app/Contents/MacOS/Xcode", 120, 900);
    add(401, 400, "clang", "/usr/bin/clang", 150, 200);
    add(500, 1, "ollama", "/usr/local/bin/ollama", 5, 6000);
    add(600, 1, "python3", "/usr/bin/python3", 250, 100); F.p[F.n - 1].badgr = 1; /* supplier worker */
}

#define CHECK(c) do { if (!(c)) { printf("FAIL line %d: %s\n", __LINE__, #c); exit(1); } } while (0)
static int logged(const char *needle) {
    static char buf[262144]; char p[300]; snprintf(p, sizeof p, "%s/events.log", DIR_);
    FILE *f = fopen(p, "r"); if (!f) return 0;
    size_t n = fread(buf, 1, sizeof buf - 1, f); buf[n] = 0; fclose(f);
    return strstr(buf, needle) != NULL;
}
static int exists(const char *name) { char p[300]; snprintf(p, sizeof p, "%s/%s", DIR_, name); return access(p, F_OK) == 0; }

static void test_config(void) {
    bc_config c; char err[100];
    bc_config_defaults(&c);
    int bad = bc_config_parse(&c, "cpu_threshold = 80\nprotect = Xcode\nsuspend = ffmpeg # batch\nstop = ollama => launchctl kickstart gui/501/x\nbogus line\ncpu_threshold = 5\n", err, sizeof err);
    CHECK(bad == 2); CHECK(c.cpu_threshold == 80);
    CHECK(c.n_protect == 1 && c.n_suspend == 1 && c.n_stop == 1);
    CHECK(!strcmp(c.stop[0].restart, "launchctl kickstart gui/501/x"));
    CHECK(err[0] != 0);
    printf("ok config\n");
}

static void test_normal_and_spike(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world();
    run(&e, 60, 30, BC_MEM_NORMAL);
    run(&e, 15, 97, BC_MEM_NORMAL);   /* 3 samples: a spike */
    run(&e, 30, 40, BC_MEM_NORMAL);
    CHECK(F.suspend_calls == 0 && F.nice_calls == 0 && F.term_calls == 0 && e.state == BC_NORMAL);
    rmrf(); printf("ok normal usage and spike\n");
}

static void test_cpu_escalation_and_protection(void) {
    bc_engine e; reset("suspend = ffmpeg\nsuspend = Xcode\nsuspend = WindowServer\nsuspend = SafariHelper\nsuspend = python3\nprotect = Xcode\n", &e); world();
    run(&e, 25, 95, BC_MEM_NORMAL);
    CHECK(F.nice_calls == 0);                      /* under 30s */
    run(&e, 15, 95, BC_MEM_NORMAL);                /* crosses 30s */
    CHECK(F.nice_calls > 0 && F.suspend_calls == 0);
    CHECK(find(200)->nice == 15 && find(201)->nice == 15);
    CHECK(find(100)->nice == 0 && find(101)->nice == 0);   /* foreground and its child */
    CHECK(find(300)->nice == 0 && find(400)->nice == 0 && find(401)->nice == 0); /* system, protected, protected child */
    CHECK(find(600)->nice == 0);                   /* supplier worker */
    run(&e, 30, 95, BC_MEM_NORMAL);                /* 60s */
    CHECK(F.suspend_calls == 1 && find(200)->stopped);
    CHECK(!find(101)->stopped && !find(300)->stopped && !find(401)->stopped && !find(600)->stopped && !find(201)->stopped);
    CHECK(exists("ledger.tsv") && e.state == BC_WARNING);
    rmrf(); printf("ok cpu escalation and protection\n");
}

static void test_not_authorised(void) {
    bc_engine e; reset("", &e); world();                 /* nothing authorised for suspend */
    run(&e, 80, 95, BC_MEM_NORMAL);
    CHECK(F.suspend_calls == 0 && F.notify_calls >= 1 && logged("no authorised workload"));
    rmrf(); printf("ok unauthorised workload never suspended\n");
}

static void test_foreground_unknown(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world(); F.fg = -1;
    run(&e, 80, 95, BC_MEM_NORMAL);
    CHECK(F.suspend_calls == 0 && F.nice_calls == 0);
    rmrf(); printf("ok unknown foreground means no intervention\n");
}

static void test_recovery(void) {
    bc_engine e; reset("suspend = ffmpeg\nsuspend = renderd\n", &e); world();
    run(&e, 70, 95, BC_MEM_NORMAL);
    CHECK(find(200)->stopped);
    find(200)->cpu_pct = 0; F.cpu = 5;
    run(&e, 100, 30, BC_MEM_NORMAL);
    CHECK(F.resume_calls == 0 && e.state == BC_RECOVERING);          /* not yet 120s */
    run(&e, 25, 30, BC_MEM_NORMAL);
    CHECK(F.resume_calls == 1 && !find(200)->stopped);               /* resumed with evidence */
    CHECK(logged("verified running"));
    run(&e, 300, 30, BC_MEM_NORMAL);
    CHECK(e.n_rec == 0 && e.state == BC_NORMAL);
    CHECK(find(200)->nice == 0);                                      /* priority restored */
    rmrf(); printf("ok recovery after 120s\n");
}

static void test_pressure_returns(void) {
    bc_engine e; reset("suspend = ffmpeg\nsuspend = renderd\n", &e); world();
    run(&e, 70, 95, BC_MEM_NORMAL);
    find(200)->cpu_pct = 0;
    /* the sustained overload suspends a second workload too */
    run(&e, 20, 95, BC_MEM_NORMAL);
    int suspended = 0; for (int i = 0; i < F.n; i++) suspended += F.p[i].stopped;
    CHECK(suspended >= 1);
    run(&e, 125, 30, BC_MEM_NORMAL);
    int resumed_before = F.resume_calls;
    CHECK(resumed_before >= 1);
    run(&e, 5, 30, BC_MEM_WARN);                                      /* pressure returns */
    int after = F.resume_calls;
    run(&e, 60, 30, BC_MEM_WARN);
    CHECK(F.resume_calls == after);                                   /* no further recovery */
    CHECK(exists("admission.block"));
    rmrf(); printf("ok pressure returning stops recovery\n");
}

static int file_has(const char *name, const char *needle) {
    static char buf[65536]; char p[300]; snprintf(p, sizeof p, "%s/%s", DIR_, name);
    FILE *f = fopen(p, "r"); if (!f) return 0;
    size_t n = fread(buf, 1, sizeof buf - 1, f); buf[n] = 0; fclose(f);
    return strstr(buf, needle) != NULL;
}

/* sustained Critical, no swap surge: only the long-sustain rule can fire */
static void test_memory(void) {
    bc_engine e; reset("stop = ollama => launchctl kickstart gui/501/com.ollama\n", &e); world();
    run(&e, 10, 30, BC_MEM_WARN);
    CHECK(exists("admission.block") && F.term_calls == 0 && e.state == BC_WARNING);
    CHECK(logged("Largest"));
    run(&e, 40, 30, BC_MEM_CRIT);
    CHECK(F.term_calls == 0 && F.suspend_calls == 0);                 /* Critical alone is not an emergency yet */
    run(&e, 30, 30, BC_MEM_CRIT);
    CHECK(F.term_calls == 1 && !find(500) && F.suspend_calls == 0);   /* sustained: graceful stop, no suspend authorised */
    CHECK(F.restart_calls == 0);                                      /* not restarted into pressure */
    run(&e, 130, 30, BC_MEM_NORMAL);
    CHECK(F.restart_calls == 1 && !strcmp(F.last_restart, "launchctl kickstart gui/501/com.ollama"));
    CHECK(!exists("admission.block"));
    F.running_after_restart = 1;
    run(&e, 20, 30, BC_MEM_NORMAL);
    CHECK(e.n_rec == 0 && logged("running again (observed)"));
    rmrf(); printf("ok memory pressure\n");
}

static void test_memory_no_safe_action(void) {
    bc_engine e; reset("", &e); world();
    run(&e, 100, 30, BC_MEM_CRIT);
    CHECK(F.term_calls == 0 && F.suspend_calls == 0 && F.nice_calls == 0 && logged("no authorised restart-safe"));
    CHECK(file_has("emergency.json", "\"result\":\"no_safe_action\"") && logged("result=no_safe_action"));
    rmrf(); printf("ok critical with no authorised action records no_safe_action\n");
}

static void test_warning_never_intervenes(void) {
    bc_engine e; reset("suspend = ffmpeg\nstop = ollama\n", &e); world();
    F.swap = 6ULL << 30; F.swap_step = 256ULL << 20;                  /* swap growing fast, but pressure is only Warning */
    run(&e, 900, 30, BC_MEM_WARN);
    CHECK(F.suspend_calls == 0 && F.term_calls == 0 && F.nice_calls == 0);
    CHECK(exists("admission.block") && logged("optional new workloads blocked") && e.state == BC_WARNING);
    CHECK(file_has("timeline.tsv", "\t1\t"));                         /* telemetry recorded */
    CHECK(!exists("emergency.json"));
    rmrf(); printf("ok warning only observes, blocks and records\n");
}

static void test_ram_and_swap_alone(void) {
    bc_engine e; reset("suspend = ffmpeg\nstop = ollama\n", &e); world();
    F.swap = 14ULL << 30;                                             /* large but stable swap, high RAM, Normal pressure */
    run(&e, 900, 30, BC_MEM_NORMAL);
    CHECK(F.suspend_calls == 0 && F.term_calls == 0 && e.state == BC_NORMAL && !exists("admission.block"));
    rmrf(); printf("ok high ram and large swap alone do nothing\n");
}

static void test_critical_spike(void) {
    bc_engine e; reset("suspend = ffmpeg\nstop = ollama\n", &e); world();
    F.swap_step = 256ULL << 20;
    run(&e, 15, 30, BC_MEM_CRIT);                                     /* shorter than the fast rule */
    F.swap_step = 0;
    run(&e, 200, 30, BC_MEM_NORMAL);
    CHECK(F.suspend_calls == 0 && F.term_calls == 0 && !exists("emergency.json"));
    rmrf(); printf("ok short critical spike does nothing\n");
}

static void test_emergency_pause_relieves(void) {
    bc_engine e; reset("suspend = ffmpeg\nsuspend = renderd\nstop = ollama\n", &e); world();
    F.swap_step = 128ULL << 20;                                       /* ~1.5 GB/min, rapidly worsening */
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(F.suspend_calls == 1 && find(200)->stopped && !find(201)->stopped);   /* largest authorised first, one at a time */
    CHECK(F.term_calls == 0 && file_has("emergency.json", "\"active\":1"));
    F.swap_step = 0;
    run(&e, 20, 30, BC_MEM_WARN);                                     /* recovering at the re-check */
    CHECK(F.term_calls == 0 && F.suspend_calls == 1);
    CHECK(file_has("emergency.json", "\"result\":\"paused_relieved\"") && file_has("emergency.json", "\"helped\":1"));
    CHECK(file_has("emergency.json", "\"action\":\"pause\"") && file_has("emergency.json", "\"swap_before\":"));
    CHECK(logged("EMERGENCY") && logged("reason=\"critical pressure with rapidly growing swap\""));
    CHECK(exists("emergency_timeline.tsv"));
    rmrf(); printf("ok emergency pauses first and stops when pressure recovers\n");
}

static void test_emergency_escalates_to_stop_then_recovers_one_by_one(void) {
    bc_engine e; reset("suspend = ffmpeg\nsuspend = renderd\nstop = ollama => launchctl kickstart gui/501/com.ollama\n", &e); world();
    F.swap_step = 128ULL << 20;
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(F.suspend_calls == 1 && F.term_calls == 0);                 /* one intervention at a time: no stop before the re-check */
    run(&e, 5, 30, BC_MEM_CRIT);                                      /* the 15 s re-check: still Critical after the pause */
    CHECK(F.term_calls == 1 && !find(500) && F.suspend_calls == 1);   /* gracefully stop exactly one */
    CHECK(file_has("emergency.json", "\"action\":\"pause+stop\""));
    F.swap_step = 0;
    run(&e, 40, 30, BC_MEM_NORMAL);                                   /* recovering at the re-check: no further action */
    CHECK(F.term_calls == 1 && F.suspend_calls == 1 && file_has("emergency.json", "\"result\":\"stopped_relieved\""));
    CHECK(F.resume_calls == 0 && F.restart_calls == 0);               /* waits for stable Normal */
    run(&e, 85, 30, BC_MEM_NORMAL);
    CHECK(F.resume_calls == 1 && F.restart_calls == 0);               /* one at a time: resume first, restart later */
    run(&e, 40, 30, BC_MEM_NORMAL);
    CHECK(F.restart_calls == 1 && !find(200)->stopped);
    rmrf(); printf("ok emergency escalates pause to stop and recovers one at a time\n");
}

static void test_emergency_exclusions(void) {
    /* foreground, system and protected processes are the largest and are authorised on purpose: still untouched */
    bc_engine e; reset("suspend = Safari\nsuspend = WindowServer\nsuspend = Xcode\nprotect = Xcode\nsuspend = ffmpeg\n", &e); world();
    F.p[0].rss = 9000ULL << 20; F.p[4].rss = 9000ULL << 20;
    F.swap_step = 128ULL << 20;
    run(&e, 60, 30, BC_MEM_CRIT);
    CHECK(!find(100)->stopped && !find(101)->stopped && !find(300)->stopped && !find(400)->stopped && !find(401)->stopped && !find(600)->stopped);
    CHECK(find(200)->stopped);                                        /* another safe workload was chosen */
    rmrf(); printf("ok foreground, system and protected processes never touched\n");
}

static void test_badgr_workload_interruptible_only_when_listed(void) {
    /* default: protected even when it is the largest and the emergency fires */
    bc_engine e; reset("suspend = ffmpeg\nstop = ollama\n", &e); world();
    F.p[8].rss = 20000ULL << 20; snprintf(F.p[8].path, sizeof F.p[8].path, "/opt/badgr/python3");
    F.swap_step = 128ULL << 20;
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(!find(600)->stopped && find(200)->stopped);
    rmrf();
    /* explicitly authorised for suspend: paused first */
    reset("suspend = python3\nstop = ollama\n", &e); world();
    F.p[8].rss = 20000ULL << 20; snprintf(F.p[8].path, sizeof F.p[8].path, "/opt/badgr/python3");
    F.swap_step = 128ULL << 20;
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(find(600)->stopped && F.suspend_calls == 1 && file_has("emergency.json", "\"action\":\"pause\""));
    rmrf();
    /* explicitly authorised for stop: gracefully terminated */
    reset("stop = python3\n", &e); world();
    F.p[8].rss = 20000ULL << 20; snprintf(F.p[8].path, sizeof F.p[8].path, "/opt/badgr/python3");
    F.swap_step = 128ULL << 20;
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(F.term_calls == 1 && !find(600) && find(500));
    rmrf();
    /* listing it never overrides foreground or protect, and priority lowering stays closed to it */
    reset("suspend = python3\nprotect = python3\n", &e); world();
    snprintf(F.p[8].path, sizeof F.p[8].path, "/opt/badgr/python3");
    F.swap_step = 128ULL << 20;
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(!find(600)->stopped);
    rmrf();
    reset("suspend = python3\n", &e); world();
    snprintf(F.p[8].path, sizeof F.p[8].path, "/opt/badgr/python3");
    run(&e, 120, 99, BC_MEM_NORMAL);
    CHECK(find(600)->nice == 0);                                      /* priority lowering never applies to Badgr workloads */
    rmrf(); printf("ok badgr workload protected by default, interruptible when listed\n");
}

static void test_emergency_repeated_critical(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world();
    run(&e, 5, 30, BC_MEM_CRIT); run(&e, 5, 30, BC_MEM_WARN);
    run(&e, 5, 30, BC_MEM_CRIT); run(&e, 5, 30, BC_MEM_WARN);
    run(&e, 20, 30, BC_MEM_CRIT);
    CHECK(F.suspend_calls == 0);                                      /* not yet 20 s into the third episode */
    run(&e, 15, 30, BC_MEM_CRIT);
    CHECK(F.suspend_calls == 1 && logged("repeated critical pressure"));
    rmrf(); printf("ok repeated critical without recovery is an emergency\n");
}

static void test_emergency_survives_restart(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world();
    F.swap_step = 128ULL << 20;
    run(&e, 35, 30, BC_MEM_CRIT);
    CHECK(file_has("emergency.json", "\"active\":1") && file_has("emergency_timeline.tsv", "\t2\t"));
    bc_engine e2;                                                     /* the Mac rebooted or Connect crashed */
    bc_config cfg; bc_config_defaults(&cfg);
    bc_engine_init(&e2, DIR_, &OPS, &cfg, getuid(), 4242);
    CHECK(e2.prev_emergency == 1 && exists("emergency.prev.json") && exists("timeline.prev.tsv"));
    CHECK(logged("previous session ended during an emergency"));
    CHECK(e2.n_rec >= 1);                                             /* ledger still knows what was paused */
    CHECK(bc_engine_release_all(&e2) == 0 && !find(200)->stopped);
    rmrf(); printf("ok emergency evidence and ledger survive restart\n");
}

static void test_crash_recovery_and_pid_reuse(void) {
    bc_engine e; reset("suspend = ffmpeg\nsuspend = renderd\n", &e); world();
    run(&e, 70, 95, BC_MEM_NORMAL);
    CHECK(find(200)->stopped);
    /* Connect dies. A new instance (or the watchdog) loads the ledger and releases. */
    bc_engine e2; bc_config cfg; bc_config_defaults(&cfg);
    bc_engine_init(&e2, DIR_, &OPS, &cfg, getuid(), 4243);
    CHECK(e2.n_rec >= 1);
    CHECK(bc_engine_release_all(&e2) == 0);
    CHECK(!find(200)->stopped && e2.n_rec == 0);
    /* PID reuse: record points at pid 200 but a different process now owns it */
    bc_engine e3; reset("suspend = ffmpeg\n", &e3); world();
    run(&e3, 70, 95, BC_MEM_NORMAL);
    find(200)->stopped = 1;
    find(200)->start_sec += 99;                                       /* new process, same pid */
    int before = F.resume_calls;
    bc_engine_release_all(&e3);
    CHECK(F.resume_calls == before && find(200)->stopped);            /* unrelated process untouched */
    rmrf(); printf("ok crash recovery and pid reuse\n");
}

static void test_failed_suspend_not_recorded(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world(); F.suspend_works = 0;
    run(&e, 70, 95, BC_MEM_NORMAL);
    CHECK(e.n_rec == 0 || !e.rec[0].suspended);
    CHECK(logged("could not be confirmed"));
    rmrf(); printf("ok unconfirmed suspend not reported as done\n");
}

static void test_priority_not_restorable(void) {
    bc_engine e; reset("", &e); world(); F.nice_works = 0;            /* lowering nice is not permitted */
    run(&e, 40, 95, BC_MEM_NORMAL);
    CHECK(find(200)->nice == 15);
    find(200)->cpu_pct = 0;
    run(&e, 220, 30, BC_MEM_NORMAL);
    CHECK(logged("could not restore priority") && e.n_rec == 0);
    rmrf(); printf("ok failed priority restore reported\n");
}

static void test_loop_budget(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world();
    for (int round = 0; round < 6; round++) {
        run(&e, 70, 95, BC_MEM_NORMAL);
        run(&e, 160, 30, BC_MEM_NORMAL);
        find(200)->cpu_pct = 300;
    }
    CHECK(F.suspend_calls <= 3);
    CHECK(logged("budget reached"));
    rmrf(); printf("ok repeated interventions are bounded\n");
}

static void test_hold(void) {
    bc_engine e; reset("suspend = ffmpeg\n", &e); world();
    run(&e, 5, 30, BC_MEM_NORMAL);
    bc_engine_hold(&e, 600);
    run(&e, 120, 99, BC_MEM_NORMAL);
    CHECK(F.suspend_calls == 0 && F.nice_calls == 0);
    rmrf(); printf("ok manual resume hold-off\n");
}

static void test_disk(void) {
    bc_engine e; reset("", &e); world(); F.disk = 1ULL << 30;
    run(&e, 20, 30, BC_MEM_NORMAL);
    CHECK(F.notify_calls == 1 && logged("low disk"));
    rmrf(); printf("ok low disk notifies once\n");
}

static void test_log_bound(void) {
    bc_engine e; reset("", &e);
    for (int i = 0; i < 80000; i++) bc_log(&e, "INFO", "filler line %d with padding to take some space aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", i);
    struct stat a, b; char p[300];
    snprintf(p, sizeof p, "%s/events.log", DIR_); CHECK(stat(p, &a) == 0);
    snprintf(p, sizeof p, "%s/events.log.1", DIR_); CHECK(stat(p, &b) == 0);
    CHECK(a.st_size + b.st_size <= 5 * 1024 * 1024);
    rmrf(); printf("ok log rotation stays under 5 MB (%lld bytes)\n", (long long)(a.st_size + b.st_size));
}

int main(void) {
    test_config(); test_normal_and_spike(); test_cpu_escalation_and_protection(); test_not_authorised();
    test_foreground_unknown(); test_recovery(); test_pressure_returns(); test_memory();
    test_memory_no_safe_action(); test_warning_never_intervenes(); test_ram_and_swap_alone(); test_critical_spike();
    test_emergency_pause_relieves(); test_emergency_escalates_to_stop_then_recovers_one_by_one(); test_emergency_exclusions(); test_badgr_workload_interruptible_only_when_listed();
    test_emergency_repeated_critical(); test_emergency_survives_restart(); test_crash_recovery_and_pid_reuse(); test_failed_suspend_not_recorded();
    test_priority_not_restorable(); test_loop_budget(); test_hold(); test_disk(); test_log_bound();
    printf("ALL PASSED\n");
    return 0;
}

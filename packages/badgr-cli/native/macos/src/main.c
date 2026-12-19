/*
 * badgrd: Badgr Connect native runtime for macOS.
 *   badgrd run       protection daemon (launchd agent com.aibadgr.connect)
 *   badgrd watchdog  independent recovery helper (launchd agent com.aibadgr.connect.watchdog)
 *   badgrd release   resume everything Connect suspended, restore priorities
 *   badgrd version
 * State lives in ~/.badgr/connect (or $BADGR_CONNECT_DIR). No network access of any kind.
 */
#include "platform.h"
#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#define VERSION "1"
static char DIR_[BC_CMD_LEN];

static void paths(void) {
    const char *d = getenv("BADGR_CONNECT_DIR");
    if (d && *d) snprintf(DIR_, sizeof DIR_, "%s", d);
    else snprintf(DIR_, sizeof DIR_, "%s/.badgr/connect", getenv("HOME") ? getenv("HOME") : "/tmp");
    char parent[BC_CMD_LEN];
    snprintf(parent, sizeof parent, "%s", DIR_);
    char *slash = strrchr(parent, '/');
    if (slash) { *slash = 0; mkdir(parent, 0700); }
    mkdir(DIR_, 0700);
}

static int open_lock(const char *name) {
    char p[BC_CMD_LEN + 32];
    snprintf(p, sizeof p, "%s/%s", DIR_, name);
    return open(p, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
}

static void load_cfg(bc_config *cfg, bc_engine *log_to) {
    char p[BC_CMD_LEN + 32], err[120];
    snprintf(p, sizeof p, "%s/config", DIR_);
    int bad = bc_config_load(cfg, p, err, sizeof err);
    if (bad > 0 && log_to) bc_log(log_to, "WARN", "config: %d line(s) ignored (%s)", bad, err);
}

static bc_engine ENG;
static dispatch_source_t timer_src, mp_src, term_src, int_src, hup_src, usr1_src;

static void tick(void) { bc_engine_tick(&ENG); }

static void shutdown_clean(void) {
    int failed = bc_engine_release_all(&ENG);
    bc_log(&ENG, "INFO", "Connect stopping%s", failed ? " (some workloads could not be confirmed restored)" : "");
    char p[BC_CMD_LEN + 32];
    snprintf(p, sizeof p, "%s/connect.pid", DIR_);
    unlink(p);
    exit(0);
}

static int cmd_run(void) {
    int lock = open_lock("connect.lock");
    if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0) return 0; /* already running: stay idempotent */
    bc_ops ops;
    bc_platform_init(&ops);
    bc_config cfg;
    bc_config_defaults(&cfg);
    bc_engine_init(&ENG, DIR_, &ops, &cfg, getuid(), getpid());
    load_cfg(&cfg, &ENG);
    ENG.cfg = cfg;
    char p[BC_CMD_LEN + 32];
    snprintf(p, sizeof p, "%s/connect.pid", DIR_);
    FILE *f = fopen(p, "w"); if (f) { fprintf(f, "%d\n", getpid()); fclose(f); }
    bc_log(&ENG, "INFO", "Connect started (pid %d)", getpid());
    if (ENG.n_rec > 0) { /* left over from a crash: release before anything else */
        bc_log(&ENG, "INFO", "recovering %d record(s) from a previous run", ENG.n_rec);
        bc_engine_release_all(&ENG);
    }

    signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN); signal(SIGHUP, SIG_IGN); signal(SIGUSR1, SIG_IGN);
    dispatch_queue_t q = dispatch_get_main_queue();

    timer_src = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
    dispatch_source_set_timer(timer_src, dispatch_time(DISPATCH_TIME_NOW, 0), 5ULL * NSEC_PER_SEC, 1ULL * NSEC_PER_SEC);
    dispatch_source_set_event_handler(timer_src, ^{ tick(); });
    dispatch_resume(timer_src);

    mp_src = dispatch_source_create(DISPATCH_SOURCE_TYPE_MEMORYPRESSURE, 0,
        DISPATCH_MEMORYPRESSURE_NORMAL | DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL, q);
    dispatch_source_set_event_handler(mp_src, ^{ tick(); }); /* react immediately to native events */
    dispatch_resume(mp_src);

    term_src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, q);
    dispatch_source_set_event_handler(term_src, ^{ shutdown_clean(); });
    dispatch_resume(term_src);
    int_src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, q);
    dispatch_source_set_event_handler(int_src, ^{ shutdown_clean(); });
    dispatch_resume(int_src);

    hup_src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGHUP, 0, q); /* reload config */
    dispatch_source_set_event_handler(hup_src, ^{ bc_config c; load_cfg(&c, &ENG); ENG.cfg = c; bc_log(&ENG, "INFO", "config reloaded"); });
    dispatch_resume(hup_src);

    usr1_src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGUSR1, 0, q); /* badgr connect resume */
    dispatch_source_set_event_handler(usr1_src, ^{
        int failed = bc_engine_release_all(&ENG);
        bc_engine_hold(&ENG, 600);
        bc_log(&ENG, "INFO", "manual resume requested; no new interventions for 10 minutes%s", failed ? " (some not confirmed)" : "");
    });
    dispatch_resume(usr1_src);

    dispatch_main();
    return 0;
}

/* Releases while no daemon is running. If the daemon is alive, asks it to release itself. */
static int cmd_release(void) {
    int lock = open_lock("connect.lock");
    if (lock >= 0 && flock(lock, LOCK_EX | LOCK_NB) == 0) {
        bc_ops ops; bc_platform_init(&ops);
        bc_config cfg; bc_config_defaults(&cfg);
        bc_engine e; bc_engine_init(&e, DIR_, &ops, &cfg, getuid(), getpid());
        load_cfg(&cfg, &e); e.cfg = cfg;
        int had = e.n_rec;
        int failed = bc_engine_release_all(&e);
        printf("released %d, not confirmed %d\n", had - failed, failed);
        return failed ? 2 : 0;
    }
    char p[BC_CMD_LEN + 32]; int pid = 0;
    snprintf(p, sizeof p, "%s/connect.pid", DIR_);
    FILE *f = fopen(p, "r"); if (f) { if (fscanf(f, "%d", &pid) != 1) pid = 0; fclose(f); }
    if (pid > 1 && kill(pid, SIGUSR1) == 0) { printf("asked running Connect to release\n"); return 0; }
    fprintf(stderr, "could not reach running Connect\n");
    return 1;
}

/* Independent of the daemon: when the daemon's lock is free it is not running, so release. */
static int cmd_watchdog(void) {
    int wl = open_lock("watchdog.lock");
    if (wl < 0 || flock(wl, LOCK_EX | LOCK_NB) != 0) return 0;
    char ledger[BC_CMD_LEN + 32];
    snprintf(ledger, sizeof ledger, "%s/ledger.tsv", DIR_);
    for (;;) {
        sleep(20);
        struct stat st;
        if (stat(ledger, &st) != 0 || st.st_size == 0) continue; /* nothing to protect */
        int lock = open_lock("connect.lock");
        if (lock < 0) continue;
        if (flock(lock, LOCK_EX | LOCK_NB) == 0) {
            bc_ops ops; bc_platform_init(&ops);
            bc_config cfg; bc_config_defaults(&cfg);
            bc_engine e; bc_engine_init(&e, DIR_, &ops, &cfg, getuid(), getpid());
            load_cfg(&cfg, &e); e.cfg = cfg;
            bc_log(&e, "INFO", "watchdog: Connect is not running, releasing %d managed record(s)", e.n_rec);
            bc_engine_release_all(&e);
            flock(lock, LOCK_UN);
        }
        close(lock);
    }
}

int main(int argc, char **argv) {
    paths();
    const char *c = argc > 1 ? argv[1] : "run";
    if (!strcmp(c, "run")) return cmd_run();
    if (!strcmp(c, "watchdog")) return cmd_watchdog();
    if (!strcmp(c, "release")) return cmd_release();
    if (!strcmp(c, "version")) { printf("badgrd %s\n", VERSION); return 0; }
    fprintf(stderr, "usage: badgrd run|watchdog|release|version\n");
    return 64;
}

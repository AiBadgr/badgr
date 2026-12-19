/*
 * Badgr Connect: portable protection core.
 *
 * The policy engine (engine.c) and config parser (config.c) are plain POSIX C
 * with no platform calls. Everything that touches the operating system goes
 * through bc_ops, implemented for macOS in platform_macos.c and faked in
 * tests/test_engine.c. The same core can later sit behind another platform.
 */
#ifndef BADGR_CONNECT_H
#define BADGR_CONNECT_H

#include <stdint.h>
#include <stddef.h>
#include <sys/types.h>

#define BC_NAME_LEN 64
#define BC_CMD_LEN 256
#define BC_MAX_PROCS 2048
#define BC_MAX_LEDGER 32
#define BC_MAX_LIST 32
#define BC_MAX_HISTORY 32
#define BC_MAX_ANCESTORS 16

enum { BC_NORMAL = 0, BC_WARNING, BC_CRITICAL, BC_RECOVERING };
enum { BC_MEM_NORMAL = 0, BC_MEM_WARN = 1, BC_MEM_CRIT = 2 };
enum { BC_MODE_RENICE = 0, BC_MODE_SUSPEND, BC_MODE_STOP };

typedef struct {
    double now;            /* monotonic seconds */
    double cpu_pct;        /* system wide, 0..100 */
    int mem_level;         /* BC_MEM_* from native memory pressure */
    uint64_t ram_total, ram_used, swap_used, disk_free;
    double self_cpu_pct;   /* Connect's own CPU */
    uint64_t self_rss;     /* Connect's own resident bytes */
} bc_sample;

typedef struct {
    int pid, ppid;
    uid_t uid;
    char name[BC_NAME_LEN];
    char path[BC_CMD_LEN];
    int64_t start_sec, start_usec;
    uint64_t rss;
    double cpu_pct;        /* percent of ONE core, recent window */
    int nice;
    int stopped;
    int badgr;             /* Badgr-managed workload */
} bc_proc;

typedef struct { char name[BC_NAME_LEN]; char restart[BC_CMD_LEN]; } bc_entry;

typedef struct {
    double cpu_threshold;       /* default 90 */
    double cpu_recover;         /* default 70, below this counts as calm */
    int cpu_throttle_secs;      /* default 30 */
    int cpu_suspend_secs;       /* default 60 (30 more after throttle) */
    int recheck_secs;           /* default 15, gap between recovery steps */
    int max_per_hour;           /* default 3 interventions per name */
    int nice_value;             /* default 15 */
    double min_hog_cpu;         /* default 25, percent of one core */
    uint64_t min_disk_free;     /* default 5 GiB */
    bc_entry protect[BC_MAX_LIST]; int n_protect;
    bc_entry suspend[BC_MAX_LIST]; int n_suspend;
    bc_entry stop[BC_MAX_LIST];    int n_stop;
} bc_config;

#define BC_STABLE_SECS 120      /* locked: not configurable */

/* Emergency protection (locked, not configurable). Warning or Critical alone is never enough. */
#define BC_EMERG_SUSTAIN_SECS 60            /* Critical this long, on its own */
#define BC_EMERG_FAST_SECS 20               /* Critical this long plus a swap surge or repeated events */
#define BC_EMERG_SWAP_SURGE (512ULL << 20)  /* swap growth since Critical began */
#define BC_EMERG_REPEAT 3                   /* Critical entries without a calm period in between */
#define BC_EMERG_REPEAT_WINDOW 600.0
#define BC_EMERG_PAUSE_CHECK 15.0           /* re-check delay after a pause */
#define BC_EMERG_STOP_CHECK 30.0            /* re-check delay after a graceful stop */
#define BC_EMERG_NO_ACTION_RETRY 60.0
#define BC_TIMELINE 60                      /* last 5 minutes at 5 s sampling */

typedef struct {
    void *ctx;
    int (*sample)(void *, bc_sample *);
    int (*list_procs)(void *, bc_proc *, int max);      /* detailed scan */
    int (*get_proc)(void *, int pid, bc_proc *);        /* 0 if present */
    int (*foreground_pid)(void *);                      /* -1 unknown */
    int (*suspend)(void *, int pid);
    int (*resume)(void *, int pid);
    int (*set_nice)(void *, int pid, int nice);
    int (*terminate)(void *, int pid);                  /* graceful only */
    int (*run_restart)(void *, const char *cmd);
    int (*count_by_name)(void *, const char *name);
    void (*notify)(void *, const char *title, const char *body);
} bc_ops;

typedef struct {
    char kind;                    /* 'P' priority or suspend, 'R' restart */
    int pid;
    int64_t start_sec, start_usec;
    uid_t uid;
    int orig_nice, suspended, niced;
    long wall;
    long restart_issued;          /* wall time, 0 if not yet issued */
    char name[BC_NAME_LEN];
} bc_rec;

typedef struct { char name[BC_NAME_LEN]; int count; double window_start; } bc_hist;

typedef struct { long wall; int mem; uint64_t swap, ram; double cpu; } bc_tl;

/* One emergency episode. Process names stay in emergency.json (local); status.json carries no names. */
typedef struct {
    int active, helped;
    long started;
    char reason[96], action[16], result[24], target[BC_NAME_LEN];
    int pressure_before, pressure_after;
    uint64_t swap_before;
    double swap_trend_mb_min;
} bc_incident;

typedef struct {
    bc_config cfg;
    bc_ops ops;
    char dir[BC_CMD_LEN];
    uid_t uid;
    int self_pid;

    bc_rec rec[BC_MAX_LEDGER]; int n_rec;
    bc_hist hist[BC_MAX_HISTORY]; int n_hist;

    int state, mem_level;
    double cpu_over_since, stable_since, next_recover, hold_until;
    double last_stop, last_suspend;
    int throttled_episode, warn_logged, admission_blocked;
    double notify_at[5];
    double swap_base_t; uint64_t swap_base; double swap_growth_per_min;
    double started;
    /* emergency protection */
    double crit_since; uint64_t swap_at_crit;
    double crit_events[BC_EMERG_REPEAT]; int n_crit_events;
    int inc_stage;              /* 0 idle, 1 paused and waiting for re-check, 2 stopped and waiting */
    double inc_check_at, emerg_next;
    bc_incident inc;
    int prev_emergency;         /* previous session ended inside an emergency */
    bc_tl tl[BC_TIMELINE]; int n_tl;
    char last_intervention[160];
    bc_sample last;
} bc_engine;

/* config.c */
void bc_config_defaults(bc_config *c);
int bc_config_parse(bc_config *c, const char *text, char *err, size_t errlen);
int bc_config_load(bc_config *c, const char *path, char *err, size_t errlen);

/* engine.c */
void bc_engine_init(bc_engine *e, const char *dir, const bc_ops *ops, const bc_config *cfg, uid_t uid, int self_pid);
void bc_engine_tick(bc_engine *e);
int bc_engine_release_all(bc_engine *e);   /* returns number not restored */
void bc_engine_hold(bc_engine *e, double secs);
const char *bc_eligibility(const bc_engine *e, const bc_proc *p, const bc_proc *all, int n, int fg, int mode);
void bc_log(bc_engine *e, const char *level, const char *fmt, ...);
int bc_ledger_load(bc_engine *e);
int bc_ledger_save(bc_engine *e);

#endif

#include "connect.h"
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LOG_MAX_BYTES (5 * 1024 * 1024 / 2) /* two files => 5 MB total */
#define HOUR 3600.0

enum { N_MEM = 0, N_DISK, N_NOACT, N_LOOP, N_CPU };

static const char *HARD_PROTECTED[] = {
    "kernel_task", "launchd", "WindowServer", "loginwindow", "Finder", "Dock",
    "SystemUIServer", "coreaudiod", "mds", "mds_stores", "mdworker", "bluetoothd",
    "distnoted", "cfprefsd", "Spotlight", "ControlCenter", "NotificationCenter",
    "securityd", "trustd", "opendirectoryd", "Docker", "docker", "com.docker.backend",
    "com.docker.vmnetd", "Docker Desktop", "vpnkit", "badgrd", "launchctl", NULL
};
static const char *SYSTEM_PREFIX[] = {
    "/System/", "/usr/bin/", "/usr/sbin/", "/usr/libexec/", "/usr/lib/", "/usr/share/",
    "/sbin/", "/bin/", "/Library/Apple/", "/private/var/db/", NULL
};

/* ---------- logging (bounded: events.log + events.log.1, 2.5 MB each) ---------- */

void bc_log(bc_engine *e, const char *level, const char *fmt, ...) {
    char path[BC_CMD_LEN + 32], line[512], msg[400];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    for (char *p = msg; *p; p++) if (*p == '\n' || *p == '\r') *p = ' ';
    snprintf(path, sizeof path, "%s/events.log", e->dir);
    struct stat st;
    if (stat(path, &st) == 0 && st.st_size >= LOG_MAX_BYTES) {
        char old[BC_CMD_LEN + 40];
        snprintf(old, sizeof old, "%s/events.log.1", e->dir);
        rename(path, old);
    }
    time_t t = time(NULL);
    struct tm tmv;
    gmtime_r(&t, &tmv);
    char ts[32];
    strftime(ts, sizeof ts, "%Y-%m-%dT%H:%M:%SZ", &tmv);
    int n = snprintf(line, sizeof line, "%s %s %s\n", ts, level, msg);
    FILE *f = fopen(path, "a");
    if (f) { fwrite(line, 1, (size_t)n, f); fclose(f); }
}

static void clean(char *dst, size_t len, const char *src) {
    size_t i = 0;
    for (; src[i] && i + 1 < len; i++) {
        unsigned char c = (unsigned char)src[i];
        dst[i] = (c < 32 || c == '"' || c == '\\' || c == '\t' || c == 127) ? '_' : (char)c;
    }
    dst[i] = 0;
}

/* ---------- ledger: written (and fsynced) before every intervention ---------- */

int bc_ledger_save(bc_engine *e) {
    char tmp[BC_CMD_LEN + 40], fin[BC_CMD_LEN + 40];
    snprintf(tmp, sizeof tmp, "%s/ledger.tsv.tmp", e->dir);
    snprintf(fin, sizeof fin, "%s/ledger.tsv", e->dir);
    FILE *f = fopen(tmp, "w");
    if (!f) return -1;
    for (int i = 0; i < e->n_rec; i++) {
        bc_rec *r = &e->rec[i];
        char nm[BC_NAME_LEN];
        clean(nm, sizeof nm, r->name);
        fprintf(f, "%c\t%d\t%lld\t%lld\t%u\t%d\t%d\t%d\t%ld\t%ld\t%s\n", r->kind, r->pid,
                (long long)r->start_sec, (long long)r->start_usec, (unsigned)r->uid, r->orig_nice,
                r->suspended, r->niced, r->wall, r->restart_issued, nm);
    }
    fflush(f);
    fsync(fileno(f));
    if (fclose(f) != 0) return -1;
    return rename(tmp, fin);
}

int bc_ledger_load(bc_engine *e) {
    char path[BC_CMD_LEN + 40];
    snprintf(path, sizeof path, "%s/ledger.tsv", e->dir);
    e->n_rec = 0;
    FILE *f = fopen(path, "r");
    if (!f) return 0;
    char line[512];
    while (fgets(line, sizeof line, f) && e->n_rec < BC_MAX_LEDGER) {
        bc_rec r;
        memset(&r, 0, sizeof r);
        long long ss, su;
        unsigned uid;
        char name[BC_NAME_LEN] = "";
        char kind;
        if (sscanf(line, "%c\t%d\t%lld\t%lld\t%u\t%d\t%d\t%d\t%ld\t%ld\t%63[^\n]", &kind, &r.pid, &ss, &su,
                   &uid, &r.orig_nice, &r.suspended, &r.niced, &r.wall, &r.restart_issued, name) >= 10
            && (kind == 'P' || kind == 'R')) {
            r.kind = kind; r.start_sec = ss; r.start_usec = su; r.uid = uid;
            snprintf(r.name, sizeof r.name, "%s", name);
            e->rec[e->n_rec++] = r;
        }
    }
    fclose(f);
    return e->n_rec;
}

static bc_rec *find_rec(bc_engine *e, char kind, int pid) {
    for (int i = 0; i < e->n_rec; i++)
        if (e->rec[i].kind == kind && e->rec[i].pid == pid) return &e->rec[i];
    return NULL;
}

static void drop_rec(bc_engine *e, bc_rec *r) {
    int idx = (int)(r - e->rec);
    memmove(&e->rec[idx], &e->rec[idx + 1], (size_t)(e->n_rec - idx - 1) * sizeof(bc_rec));
    e->n_rec--;
}

/* ---------- eligibility ---------- */

static int name_match(const bc_proc *p, const char *pat) {
    if (!*pat) return 0;
    if (!strcasecmp(p->name, pat)) return 1;
    const char *base = strrchr(p->path, '/');
    if (base && !strcasecmp(base + 1, pat)) return 1;
    char needle[BC_NAME_LEN + 8];
    snprintf(needle, sizeof needle, "/%s.app/", pat);
    size_t nl = strlen(needle);
    for (const char *s = p->path; *s; s++)
        if (!strncasecmp(s, needle, nl)) return 1;
    return 0;
}

static const bc_proc *find_pid(const bc_proc *all, int n, int pid) {
    for (int i = 0; i < n; i++) if (all[i].pid == pid) return &all[i];
    return NULL;
}

static int in_list(const bc_proc *p, const bc_entry *l, int n) {
    for (int i = 0; i < n; i++) if (name_match(p, l[i].name)) return 1;
    return 0;
}

/* Returns NULL when the process may be touched in this mode, otherwise the reason it may not. */
const char *bc_eligibility(const bc_engine *e, const bc_proc *p, const bc_proc *all, int n, int fg, int mode) {
    if (p->pid <= 1 || p->pid == e->self_pid) return "system or self";
    if (p->uid != e->uid) return "not owned by user";
    if (p->stopped) return "already stopped";
    for (int i = 0; HARD_PROTECTED[i]; i++)
        if (!strcasecmp(p->name, HARD_PROTECTED[i])) return "system process";
    for (int i = 0; SYSTEM_PREFIX[i]; i++)
        if (!strncmp(p->path, SYSTEM_PREFIX[i], strlen(SYSTEM_PREFIX[i]))) return "system process";
    if (fg < 0) return "foreground application unknown";
    /* the process itself and every ancestor: foreground app, user protected app */
    const bc_proc *cur = p;
    for (int depth = 0; cur && depth < BC_MAX_ANCESTORS; depth++) {
        if (cur->pid == fg) return "foreground application";
        if (in_list(cur, e->cfg.protect, e->cfg.n_protect)) return "user protected";
        if (cur->ppid <= 1) break;
        cur = find_pid(all, n, cur->ppid);
    }
    /* Badgr-managed workloads stay protected unless the user explicitly lists them for this action. Foreground, system and protected rules above still apply. */
    if (p->badgr && mode == BC_MODE_SUSPEND && !in_list(p, e->cfg.suspend, e->cfg.n_suspend)) return "badgr-managed workload";
    if (p->badgr && mode == BC_MODE_STOP && !in_list(p, e->cfg.stop, e->cfg.n_stop)) return "badgr-managed workload";
    if (p->badgr && mode != BC_MODE_SUSPEND && mode != BC_MODE_STOP) return "badgr-managed workload";
    if (mode == BC_MODE_SUSPEND && !in_list(p, e->cfg.suspend, e->cfg.n_suspend)) return "not authorised for suspend";
    if (mode == BC_MODE_STOP && !in_list(p, e->cfg.stop, e->cfg.n_stop)) return "not authorised for stop";
    return NULL;
}

/* ---------- helpers ---------- */

static int same_identity(const bc_rec *r, const bc_proc *p) {
    return r->pid == p->pid && r->start_sec == p->start_sec && r->start_usec == p->start_usec
        && r->uid == p->uid && !strncmp(r->name, p->name, 40);
}

static int notify_ok(bc_engine *e, int kind, double every) {
    double now = e->last.now;
    if (e->notify_at[kind] != 0 && now - e->notify_at[kind] < every) return 0;
    e->notify_at[kind] = now;
    return 1;
}

static void top_consumers(const bc_proc *all, int n, int by_mem, char *out, size_t len) {
    int used[3] = {-1, -1, -1};
    out[0] = 0;
    for (int k = 0; k < 3; k++) {
        int best = -1;
        for (int i = 0; i < n; i++) {
            if (i == used[0] || i == used[1]) continue;
            if (best < 0 || (by_mem ? all[i].rss > all[best].rss : all[i].cpu_pct > all[best].cpu_pct)) best = i;
        }
        if (best < 0) break;
        used[k] = best;
        char one[120], nm[BC_NAME_LEN];
        clean(nm, sizeof nm, all[best].name);
        if (by_mem) snprintf(one, sizeof one, "%s%s %llu MB", k ? ", " : "", nm, (unsigned long long)(all[best].rss >> 20));
        else snprintf(one, sizeof one, "%s%s %.0f%%", k ? ", " : "", nm, all[best].cpu_pct);
        strncat(out, one, len - strlen(out) - 1);
    }
}

/* per-name budget so a stubborn workload cannot cause an intervention loop */
static int budget_ok(bc_engine *e, const char *name) {
    double now = e->last.now;
    for (int i = 0; i < e->n_hist; i++) {
        if (strcmp(e->hist[i].name, name)) continue;
        if (now - e->hist[i].window_start > HOUR) { e->hist[i].window_start = now; e->hist[i].count = 0; }
        return e->hist[i].count < e->cfg.max_per_hour;
    }
    return 1;
}

static void budget_use(bc_engine *e, const char *name) {
    double now = e->last.now;
    for (int i = 0; i < e->n_hist; i++) {
        if (!strcmp(e->hist[i].name, name)) {
            if (now - e->hist[i].window_start > HOUR) { e->hist[i].window_start = now; e->hist[i].count = 0; }
            e->hist[i].count++;
            return;
        }
    }
    int slot = e->n_hist < BC_MAX_HISTORY ? e->n_hist++ : 0;
    snprintf(e->hist[slot].name, BC_NAME_LEN, "%s", name);
    e->hist[slot].count = 1;
    e->hist[slot].window_start = now;
}

static void mark(bc_engine *e, const char *what, const bc_proc *p) {
    char nm[BC_NAME_LEN];
    clean(nm, sizeof nm, p->name);
    snprintf(e->last_intervention, sizeof e->last_intervention, "%s %s (pid %d)", what, nm, p->pid);
    bc_log(e, "INTERVENE", "%s", e->last_intervention);
}

static int cmp_cpu(const void *a, const void *b) {
    double x = (*(const bc_proc **)a)->cpu_pct, y = (*(const bc_proc **)b)->cpu_pct;
    return x < y ? 1 : x > y ? -1 : 0;
}

static bc_proc procs_buf[BC_MAX_PROCS];

/* ---------- interventions ---------- */

static int do_throttle(bc_engine *e) {
    int n = e->ops.list_procs(e->ops.ctx, procs_buf, BC_MAX_PROCS);
    int fg = e->ops.foreground_pid(e->ops.ctx);
    static const bc_proc *cand[BC_MAX_PROCS];
    int nc = 0;
    for (int i = 0; i < n; i++)
        if (procs_buf[i].cpu_pct >= e->cfg.min_hog_cpu && procs_buf[i].nice < e->cfg.nice_value
            && !bc_eligibility(e, &procs_buf[i], procs_buf, n, fg, BC_MODE_RENICE) && budget_ok(e, procs_buf[i].name))
            cand[nc++] = &procs_buf[i];
    qsort(cand, (size_t)nc, sizeof cand[0], cmp_cpu);
    int done = 0;
    for (int i = 0; i < nc && i < 3 && e->n_rec < BC_MAX_LEDGER; i++) {
        const bc_proc *p = cand[i];
        bc_rec *r = find_rec(e, 'P', p->pid);
        if (!r) {
            r = &e->rec[e->n_rec++];
            memset(r, 0, sizeof *r);
            r->kind = 'P'; r->pid = p->pid; r->start_sec = p->start_sec; r->start_usec = p->start_usec;
            r->uid = p->uid; r->orig_nice = p->nice; r->wall = (long)time(NULL);
            snprintf(r->name, sizeof r->name, "%s", p->name);
        }
        r->niced = 1;
        if (bc_ledger_save(e) != 0) { bc_log(e, "ERROR", "cannot persist intervention record; no action taken"); drop_rec(e, r); continue; }
        bc_proc cur;
        if (e->ops.get_proc(e->ops.ctx, p->pid, &cur) != 0 || !same_identity(r, &cur)
            || e->ops.set_nice(e->ops.ctx, p->pid, e->cfg.nice_value) != 0
            || e->ops.get_proc(e->ops.ctx, p->pid, &cur) != 0 || cur.nice != e->cfg.nice_value) {
            bc_log(e, "WARN", "could not lower priority of %s (pid %d)", p->name, p->pid);
            if (!r->suspended) { drop_rec(e, r); bc_ledger_save(e); }
            continue;
        }
        budget_use(e, p->name);
        mark(e, "lowered priority of", p);
        done++;
    }
    if (!done) {
        char top[300];
        top_consumers(procs_buf, n, 0, top, sizeof top);
        bc_log(e, "WARN", "sustained CPU overload, no safe priority change. Largest: %s", top);
        if (notify_ok(e, N_CPU, 600)) e->ops.notify(e->ops.ctx, "Badgr Connect: high CPU", top);
    }
    return done;
}

/* by_mem 0: CPU overload path (largest CPU hog). by_mem 1: emergency path (largest resident memory, any listed workload). */
static int suspend_best(bc_engine *e, int by_mem, bc_proc *out) {
    int n = e->ops.list_procs(e->ops.ctx, procs_buf, BC_MAX_PROCS);
    int fg = e->ops.foreground_pid(e->ops.ctx);
    const bc_proc *best = NULL;
    for (int i = 0; i < n; i++) {
        const bc_proc *p = &procs_buf[i];
        if ((!by_mem && p->cpu_pct < e->cfg.min_hog_cpu) || bc_eligibility(e, p, procs_buf, n, fg, BC_MODE_SUSPEND)) continue;
        if (!budget_ok(e, p->name)) {
            if (notify_ok(e, N_LOOP, HOUR)) {
                char msg[160];
                snprintf(msg, sizeof msg, "%s keeps overloading the CPU. Automatic action paused for it.", p->name);
                e->ops.notify(e->ops.ctx, "Badgr Connect", msg);
            }
            bc_log(e, "WARN", "intervention budget reached for %s; leaving it alone", p->name);
            continue;
        }
        if (!best || (by_mem ? p->rss > best->rss : p->cpu_pct > best->cpu_pct)) best = p;
    }
    if (!best || e->n_rec >= BC_MAX_LEDGER) {
        char top[300];
        top_consumers(procs_buf, n, by_mem, top, sizeof top);
        if (by_mem) return 0; /* the emergency path records and reports no_safe_action itself */
        bc_log(e, "WARN", "sustained CPU overload, no authorised workload to suspend. Largest: %s", top);
        if (notify_ok(e, N_NOACT, 600)) e->ops.notify(e->ops.ctx, "Badgr Connect: no safe action", top);
        return 0;
    }
    bc_rec *r = find_rec(e, 'P', best->pid);
    if (!r) {
        r = &e->rec[e->n_rec++];
        memset(r, 0, sizeof *r);
        r->kind = 'P'; r->pid = best->pid; r->start_sec = best->start_sec; r->start_usec = best->start_usec;
        r->uid = best->uid; r->orig_nice = best->nice; r->wall = (long)time(NULL);
        snprintf(r->name, sizeof r->name, "%s", best->name);
    }
    r->suspended = 1;
    if (bc_ledger_save(e) != 0) { bc_log(e, "ERROR", "cannot persist intervention record; no action taken"); r->suspended = 0; return 0; }
    bc_proc cur;
    if (e->ops.get_proc(e->ops.ctx, best->pid, &cur) != 0 || !same_identity(r, &cur)) {
        bc_log(e, "WARN", "process identity changed before suspend; not touching pid %d", best->pid);
        r->suspended = 0;
        if (!r->niced) { drop_rec(e, r); bc_ledger_save(e); }
        return 0;
    }
    e->ops.suspend(e->ops.ctx, best->pid);
    if (e->ops.get_proc(e->ops.ctx, best->pid, &cur) != 0 || !cur.stopped) {
        bc_log(e, "WARN", "suspend of %s (pid %d) could not be confirmed", best->name, best->pid);
        e->ops.resume(e->ops.ctx, best->pid);
        r->suspended = 0;
        if (!r->niced) { drop_rec(e, r); }
        bc_ledger_save(e);
        return 0;
    }
    budget_use(e, best->name);
    mark(e, "suspended", best);
    if (out) *out = *best;
    return 1;
}

static int do_suspend(bc_engine *e) { return suspend_best(e, 0, NULL); }

static int do_stop(bc_engine *e, bc_proc *out) {
    int n = e->ops.list_procs(e->ops.ctx, procs_buf, BC_MAX_PROCS);
    int fg = e->ops.foreground_pid(e->ops.ctx);
    const bc_proc *best = NULL;
    for (int i = 0; i < n; i++) {
        const bc_proc *p = &procs_buf[i];
        if (bc_eligibility(e, p, procs_buf, n, fg, BC_MODE_STOP) || !budget_ok(e, p->name)) continue;
        if (!best || p->rss > best->rss) best = p;
    }
    if (!best || e->n_rec >= BC_MAX_LEDGER) {
        char top[300];
        top_consumers(procs_buf, n, 1, top, sizeof top);
        bc_log(e, "WARN", "emergency memory pressure, no authorised restart-safe workload to stop. Largest: %s", top);
        if (notify_ok(e, N_NOACT, 600)) e->ops.notify(e->ops.ctx, "Badgr Connect: memory is critical", top);
        return 0;
    }
    bc_rec *r = &e->rec[e->n_rec++];
    memset(r, 0, sizeof *r);
    r->kind = 'R'; r->pid = best->pid; r->start_sec = best->start_sec; r->start_usec = best->start_usec;
    r->uid = best->uid; r->wall = (long)time(NULL);
    snprintf(r->name, sizeof r->name, "%s", best->name);
    if (bc_ledger_save(e) != 0) { drop_rec(e, r); bc_log(e, "ERROR", "cannot persist intervention record; no action taken"); return 0; }
    bc_proc cur;
    if (e->ops.get_proc(e->ops.ctx, best->pid, &cur) != 0 || !same_identity(r, &cur)) {
        drop_rec(e, r); bc_ledger_save(e);
        return 0;
    }
    e->ops.terminate(e->ops.ctx, best->pid);
    budget_use(e, best->name);
    mark(e, "gracefully stopped", best);
    if (out) *out = *best;
    return 1;
}

/* ---------- restore / recovery ---------- */

static const char *restart_cmd(const bc_engine *e, const char *name) {
    for (int i = 0; i < e->cfg.n_stop; i++)
        if (!strcasecmp(e->cfg.stop[i].name, name)) return e->cfg.stop[i].restart;
    return "";
}

/* Restores one 'P' record. Returns 1 when evidence shows it is back to normal. */
static int restore_p(bc_engine *e, bc_rec *r) {
    bc_proc cur;
    if (e->ops.get_proc(e->ops.ctx, r->pid, &cur) != 0) {
        bc_log(e, "INFO", "%s (pid %d) exited; nothing to restore", r->name, r->pid);
        return 1;
    }
    if (!same_identity(r, &cur)) {
        bc_log(e, "INFO", "pid %d now belongs to a different process; left untouched", r->pid);
        return 1;
    }
    int ok = 1;
    if (r->suspended) {
        e->ops.resume(e->ops.ctx, r->pid);
        if (e->ops.get_proc(e->ops.ctx, r->pid, &cur) == 0 && cur.stopped) {
            bc_log(e, "ERROR", "resume of %s (pid %d) not confirmed", r->name, r->pid);
            ok = 0;
        } else {
            bc_log(e, "RECOVER", "resumed %s (pid %d), verified running", r->name, r->pid);
            r->suspended = 0;
        }
    }
    if (ok && r->niced) {
        e->ops.set_nice(e->ops.ctx, r->pid, r->orig_nice);
        if (e->ops.get_proc(e->ops.ctx, r->pid, &cur) == 0 && cur.nice == r->orig_nice)
            bc_log(e, "RECOVER", "restored priority of %s (pid %d) to %d", r->name, r->pid, r->orig_nice);
        else
            bc_log(e, "WARN", "could not restore priority of %s (pid %d); the system did not allow it", r->name, r->pid);
        r->niced = 0;
    }
    return ok;
}

static void recover_step(bc_engine *e) {
    for (int i = 0; i < e->n_rec; i++) {
        bc_rec *r = &e->rec[i];
        if (r->kind != 'P') continue;
        if (restore_p(e, r)) {
            drop_rec(e, r);
            bc_ledger_save(e);
            e->next_recover = e->last.now + e->cfg.recheck_secs;
        } else {
            e->next_recover = e->last.now + 60; /* back off on a failed resume */
        }
        return;
    }
    for (int i = 0; i < e->n_rec; i++) {
        bc_rec *r = &e->rec[i];
        if (r->kind != 'R') continue;
        const char *cmd = restart_cmd(e, r->name);
        if (!r->restart_issued) {
            bc_proc cur;
            if (e->ops.get_proc(e->ops.ctx, r->pid, &cur) == 0 && same_identity(r, &cur)) {
                bc_log(e, "WARN", "%s did not exit after the stop request; not restarting or forcing it", r->name);
                e->ops.notify(e->ops.ctx, "Badgr Connect", "A workload ignored the stop request. No force quit was used.");
                drop_rec(e, r); bc_ledger_save(e);
                return;
            }
            if (!*cmd) {
                bc_log(e, "INFO", "%s has no restart command; its supervisor is expected to restart it", r->name);
            } else if (e->ops.run_restart(e->ops.ctx, cmd) != 0) {
                bc_log(e, "ERROR", "restart command for %s failed to start", r->name);
                drop_rec(e, r); bc_ledger_save(e);
                return;
            } else {
                bc_log(e, "RECOVER", "restart command issued for %s", r->name);
            }
            r->restart_issued = (long)time(NULL);
            bc_ledger_save(e);
            e->next_recover = e->last.now + e->cfg.recheck_secs;
            return;
        }
        if (e->ops.count_by_name(e->ops.ctx, r->name) > 0) {
            bc_log(e, "RECOVER", "%s is running again (observed)", r->name);
            drop_rec(e, r); bc_ledger_save(e);
        } else if ((long)time(NULL) - r->restart_issued > 60) {
            bc_log(e, "ERROR", "%s was not observed running after restart", r->name);
            e->ops.notify(e->ops.ctx, "Badgr Connect", "A restarted workload did not come back. Check it manually.");
            drop_rec(e, r); bc_ledger_save(e);
        }
        e->next_recover = e->last.now + e->cfg.recheck_secs;
        return;
    }
}

int bc_engine_release_all(bc_engine *e) {
    int failed = 0;
    bc_ledger_load(e);
    while (e->n_rec > 0) {
        bc_rec *r = &e->rec[0];
        int done = 1;
        if (r->kind == 'P') {
            done = restore_p(e, r);
        } else {
            const char *cmd = restart_cmd(e, r->name);
            bc_proc cur;
            int alive = e->ops.get_proc(e->ops.ctx, r->pid, &cur) == 0 && same_identity(r, &cur);
            if (!r->restart_issued && !alive && *cmd) {
                if (e->ops.run_restart(e->ops.ctx, cmd) == 0) bc_log(e, "RECOVER", "restart command issued for %s", r->name);
                else { bc_log(e, "ERROR", "restart command for %s failed to start", r->name); failed++; }
            }
        }
        if (!done) failed++;
        drop_rec(e, r); /* a failed resume is reported, never reported as restored */
    }
    bc_ledger_save(e);
    e->admission_blocked = 0;
    char path[BC_CMD_LEN + 40];
    snprintf(path, sizeof path, "%s/admission.block", e->dir);
    unlink(path);
    return failed;
}

void bc_engine_hold(bc_engine *e, double secs) { e->hold_until = e->last.now + secs; }

/* ---------- status file ---------- */

static void write_status(bc_engine *e) {
    static const char *names[] = {"NORMAL", "WARNING", "CRITICAL", "RECOVERING"};
    static const char *mem[] = {"NORMAL", "WARNING", "CRITICAL"};
    char tmp[BC_CMD_LEN + 40], fin[BC_CMD_LEN + 40];
    snprintf(tmp, sizeof tmp, "%s/status.json.tmp", e->dir);
    snprintf(fin, sizeof fin, "%s/status.json", e->dir);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    const bc_sample *s = &e->last;
    int susp = 0;
    for (int i = 0; i < e->n_rec; i++) if (e->rec[i].kind == 'P' && e->rec[i].suspended) susp++;
    fprintf(f, "{\"version\":1,\"pid\":%d,\"updated\":%ld,\"uptime_s\":%.0f,\"state\":\"%s\",\"memory_pressure\":\"%s\","
               "\"cpu_pct\":%.1f,\"ram_used\":%llu,\"ram_total\":%llu,\"swap_used\":%llu,\"swap_growth_per_min\":%.0f,"
               "\"disk_free\":%llu,\"self_rss\":%llu,\"self_cpu_pct\":%.2f,\"suspended_count\":%d,\"admission_blocked\":%d,"
               "\"emergency\":{\"active\":%d,\"result\":\"%s\",\"action\":\"%s\",\"reason\":\"%s\",\"helped\":%d,\"started\":%ld,\"previous_session\":%d},"
               "\"last_intervention\":\"%s\",\"suspended\":[",
            e->self_pid, (long)time(NULL), s->now - e->started, names[e->state], mem[e->mem_level], s->cpu_pct,
            (unsigned long long)s->ram_used, (unsigned long long)s->ram_total, (unsigned long long)s->swap_used,
            e->swap_growth_per_min, (unsigned long long)s->disk_free, (unsigned long long)s->self_rss, s->self_cpu_pct,
            susp, e->admission_blocked, e->inc.active, e->inc.result, e->inc.action, e->inc.reason, e->inc.helped, e->inc.started,
            e->prev_emergency, e->last_intervention);
    int first = 1;
    for (int i = 0; i < e->n_rec; i++) {
        if (e->rec[i].kind != 'P' || !e->rec[i].suspended) continue;
        char nm[BC_NAME_LEN];
        clean(nm, sizeof nm, e->rec[i].name);
        fprintf(f, "%s{\"pid\":%d,\"name\":\"%s\",\"since\":%ld}", first ? "" : ",", e->rec[i].pid, nm, e->rec[i].wall);
        first = 0;
    }
    fprintf(f, "]}\n");
    fclose(f);
    rename(tmp, fin);
}

static void set_admission(bc_engine *e, int block) {
    if (block == e->admission_blocked) return;
    char path[BC_CMD_LEN + 40];
    snprintf(path, sizeof path, "%s/admission.block", e->dir);
    if (block) { FILE *f = fopen(path, "w"); if (f) fclose(f); }
    else unlink(path);
    e->admission_blocked = block;
    bc_log(e, "INFO", block ? "optional new workloads blocked (memory pressure)" : "optional new workloads allowed again");
}


/* ---------- emergency protection ---------- */

static void write_timeline(bc_engine *e, const char *name, int durable) {
    char tmp[BC_CMD_LEN + 48], fin[BC_CMD_LEN + 48];
    snprintf(tmp, sizeof tmp, "%s/%s.tmp", e->dir, name);
    snprintf(fin, sizeof fin, "%s/%s", e->dir, name);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    for (int i = 0; i < e->n_tl; i++)
        fprintf(f, "%ld\t%d\t%llu\t%llu\t%.1f\n", e->tl[i].wall, e->tl[i].mem, (unsigned long long)e->tl[i].swap,
                (unsigned long long)e->tl[i].ram, e->tl[i].cpu);
    fflush(f);
    if (durable) fsync(fileno(f));
    if (fclose(f) == 0) rename(tmp, fin);
}

static void timeline_push(bc_engine *e, const bc_sample *s) {
    if (e->n_tl == BC_TIMELINE) { memmove(&e->tl[0], &e->tl[1], sizeof(bc_tl) * (BC_TIMELINE - 1)); e->n_tl--; }
    bc_tl *t = &e->tl[e->n_tl++];
    t->wall = (long)time(NULL); t->mem = s->mem_level; t->swap = s->swap_used; t->ram = s->ram_used; t->cpu = s->cpu_pct;
    write_timeline(e, "timeline.tsv", 0);
}

/* emergency.json is local only (it names the process). A restart mid-emergency keeps it as emergency.prev.json. */
static void write_incident(bc_engine *e) {
    static const char *lv[] = {"normal", "warning", "critical"};
    char tmp[BC_CMD_LEN + 48], fin[BC_CMD_LEN + 48], nm[BC_NAME_LEN];
    snprintf(tmp, sizeof tmp, "%s/emergency.json.tmp", e->dir);
    snprintf(fin, sizeof fin, "%s/emergency.json", e->dir);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    const bc_incident *i = &e->inc;
    clean(nm, sizeof nm, i->target);
    fprintf(f, "{\"version\":1,\"active\":%d,\"started\":%ld,\"reason\":\"%s\",\"pressure_before\":\"%s\",\"pressure_after\":\"%s\","
               "\"swap_before\":%llu,\"swap_trend_mb_per_min\":%.0f,\"action\":\"%s\",\"target\":\"%s\",\"result\":\"%s\",\"helped\":%d}\n",
            i->active, i->started, i->reason, lv[i->pressure_before], lv[i->pressure_after], (unsigned long long)i->swap_before,
            i->swap_trend_mb_min, i->action, nm, i->result, i->helped);
    fflush(f);
    fsync(fileno(f));
    if (fclose(f) == 0) rename(tmp, fin);
    write_timeline(e, "emergency_timeline.tsv", 1);
}

static void incident_log(bc_engine *e) {
    const bc_incident *i = &e->inc;
    bc_log(e, "EMERGENCY", "result=%s action=%s target=%s reason=\"%s\" pressure_before=%d pressure_after=%d swap_before_mb=%llu "
           "swap_trend_mb_per_min=%.0f helped=%d", i->result, i->action, i->target[0] ? i->target : "-", i->reason, i->pressure_before,
           i->pressure_after, (unsigned long long)(i->swap_before >> 20), i->swap_trend_mb_min, i->helped);
}

static void track_critical(bc_engine *e, const bc_sample *s, int prev_level) {
    double now = s->now;
    if (s->mem_level == BC_MEM_CRIT) {
        if (e->crit_since == 0) { e->crit_since = now; e->swap_at_crit = s->swap_used; }
        if (prev_level != BC_MEM_CRIT) {
            if (e->n_crit_events == BC_EMERG_REPEAT) { memmove(&e->crit_events[0], &e->crit_events[1], sizeof(double) * (BC_EMERG_REPEAT - 1)); e->n_crit_events--; }
            e->crit_events[e->n_crit_events++] = now;
        }
    } else e->crit_since = 0;
    if (e->stable_since && now - e->stable_since >= BC_STABLE_SECS) e->n_crit_events = 0; /* recovered: history cleared */
}

/* Returns a short reason when evidence says the Mac is heading toward failure, otherwise NULL. */
static const char *emergency_reason(bc_engine *e) {
    const bc_sample *s = &e->last;
    if (s->mem_level != BC_MEM_CRIT || e->crit_since == 0) return NULL;
    double dur = s->now - e->crit_since;
    int surge = s->swap_used > e->swap_at_crit && s->swap_used - e->swap_at_crit >= BC_EMERG_SWAP_SURGE;
    int repeated = 0;
    for (int i = 0; i < e->n_crit_events; i++) if (s->now - e->crit_events[i] <= BC_EMERG_REPEAT_WINDOW) repeated++;
    repeated = repeated >= BC_EMERG_REPEAT;
    if (dur >= BC_EMERG_FAST_SECS && surge) return "critical pressure with rapidly growing swap";
    if (dur >= BC_EMERG_FAST_SECS && repeated) return "repeated critical pressure without recovery";
    if (dur >= BC_EMERG_SUSTAIN_SECS) return "sustained critical pressure";
    return NULL;
}

static void incident_open(bc_engine *e, const char *reason) {
    const bc_sample *s = &e->last;
    memset(&e->inc, 0, sizeof e->inc);
    e->inc.active = 1; e->inc.started = (long)time(NULL);
    snprintf(e->inc.reason, sizeof e->inc.reason, "%s", reason);
    e->inc.pressure_before = s->mem_level; e->inc.swap_before = s->swap_used;
    double mins = (s->now - e->crit_since) / 60.0;
    e->inc.swap_trend_mb_min = mins > 0 && s->swap_used > e->swap_at_crit ? (double)(s->swap_used - e->swap_at_crit) / (1024.0 * 1024.0) / mins : 0;
    snprintf(e->inc.result, sizeof e->inc.result, "started");
    snprintf(e->inc.action, sizeof e->inc.action, "none");
}

static void incident_close(bc_engine *e, const char *result, int helped) {
    e->inc.pressure_after = e->mem_level;
    e->inc.helped = helped;
    snprintf(e->inc.result, sizeof e->inc.result, "%s", result);
    e->inc.active = 0;
    e->inc_stage = 0;
    write_incident(e);
    incident_log(e);
}

/*
 * One intervention at a time, each followed by a re-check:
 *   pause the largest authorised workload -> re-check -> if still Critical, gracefully stop one -> re-check.
 * Nothing is done unless emergency_reason() holds, and nothing once pressure is no longer Critical.
 */
static void emergency_step(bc_engine *e) {
    double now = e->last.now;
    if (e->inc_stage) {
        if (now < e->inc_check_at) return;
        if (e->mem_level != BC_MEM_CRIT) { incident_close(e, e->inc_stage == 1 ? "paused_relieved" : "stopped_relieved", 1); return; }
        if (e->inc_stage == 1) {
            e->inc.pressure_after = e->mem_level;
            bc_log(e, "EMERGENCY", "pause did not relieve pressure; trying a graceful stop");
            bc_proc p;
            if (do_stop(e, &p)) {
                snprintf(e->inc.action, sizeof e->inc.action, "pause+stop");
                snprintf(e->inc.target, sizeof e->inc.target, "%s", p.name);
                e->inc_stage = 2; e->inc_check_at = now + BC_EMERG_STOP_CHECK;
                snprintf(e->inc.result, sizeof e->inc.result, "stop_issued");
                write_incident(e);
                return;
            }
            incident_close(e, "pause_no_effect", 0);
            e->emerg_next = now + BC_EMERG_NO_ACTION_RETRY;
            return;
        }
        incident_close(e, "stop_no_effect", 0);
        e->emerg_next = now + BC_EMERG_NO_ACTION_RETRY;
        return;
    }
    const char *why = emergency_reason(e);
    if (!why || now < e->emerg_next) return;
    incident_open(e, why);
    bc_log(e, "EMERGENCY", "protection activated: %s", why);
    bc_proc p;
    if (suspend_best(e, 1, &p)) {
        snprintf(e->inc.action, sizeof e->inc.action, "pause");
        snprintf(e->inc.target, sizeof e->inc.target, "%s", p.name);
        snprintf(e->inc.result, sizeof e->inc.result, "paused");
        e->inc_stage = 1; e->inc_check_at = now + BC_EMERG_PAUSE_CHECK;
        write_incident(e);
        return;
    }
    if (do_stop(e, &p)) {
        snprintf(e->inc.action, sizeof e->inc.action, "stop");
        snprintf(e->inc.target, sizeof e->inc.target, "%s", p.name);
        snprintf(e->inc.result, sizeof e->inc.result, "stop_issued");
        e->inc_stage = 2; e->inc_check_at = now + BC_EMERG_STOP_CHECK;
        write_incident(e);
        return;
    }
    incident_close(e, "no_safe_action", 0);
    e->emerg_next = now + BC_EMERG_NO_ACTION_RETRY;
}

/* ---------- main entry points ---------- */

void bc_engine_init(bc_engine *e, const char *dir, const bc_ops *ops, const bc_config *cfg, uid_t uid, int self_pid) {
    memset(e, 0, sizeof *e);
    snprintf(e->dir, sizeof e->dir, "%s", dir);
    e->ops = *ops;
    e->cfg = *cfg;
    e->uid = uid;
    e->self_pid = self_pid;
    e->mem_level = BC_MEM_NORMAL;
    e->state = BC_NORMAL;
    char a[BC_CMD_LEN + 48], b[BC_CMD_LEN + 48];
    snprintf(a, sizeof a, "%s/timeline.tsv", dir); snprintf(b, sizeof b, "%s/timeline.prev.tsv", dir);
    struct stat st;
    if (stat(a, &st) == 0 && st.st_size > 0) rename(a, b); /* last resource timeline of the previous session */
    snprintf(a, sizeof a, "%s/emergency.json", dir);
    FILE *f = fopen(a, "r");
    if (f) {
        char buf[512]; size_t n = fread(buf, 1, sizeof buf - 1, f); buf[n] = 0; fclose(f);
        if (strstr(buf, "\"active\":1")) {
            snprintf(b, sizeof b, "%s/emergency.prev.json", dir);
            rename(a, b);
            e->prev_emergency = 1;
        }
    }
    bc_ledger_load(e);
    if (e->prev_emergency) bc_log(e, "EMERGENCY", "previous session ended during an emergency; see emergency.prev.json and timeline.prev.tsv");
}

void bc_engine_tick(bc_engine *e) {
    bc_sample s;
    memset(&s, 0, sizeof s);
    if (e->ops.sample(e->ops.ctx, &s) != 0) { bc_log(e, "ERROR", "sampling failed"); return; }
    e->last = s;
    double now = s.now;
    if (e->started == 0) e->started = now;
    if (e->swap_base_t == 0) { e->swap_base_t = now; e->swap_base = s.swap_used; }
    else if (now - e->swap_base_t >= 60) {
        e->swap_growth_per_min = ((double)s.swap_used - (double)e->swap_base) / ((now - e->swap_base_t) / 60.0);
        e->swap_base_t = now; e->swap_base = s.swap_used;
    }

    int prev_level = e->mem_level;
    e->mem_level = s.mem_level;
    timeline_push(e, &s);

    /* CPU: a single calm sample ends the episode, so spikes never qualify */
    if (s.cpu_pct > e->cfg.cpu_threshold) { if (e->cpu_over_since == 0) e->cpu_over_since = now; }
    else { e->cpu_over_since = 0; e->throttled_episode = 0; }
    double over = e->cpu_over_since ? now - e->cpu_over_since : 0;

    int calm = s.mem_level == BC_MEM_NORMAL && s.cpu_pct <= e->cfg.cpu_recover;
    if (!calm) e->stable_since = 0; else if (e->stable_since == 0) e->stable_since = now;

    track_critical(e, &s, prev_level);
    set_admission(e, s.mem_level >= BC_MEM_WARN);

    int held = now < e->hold_until;
    if (s.mem_level >= BC_MEM_WARN && !e->warn_logged) {
        e->warn_logged = 1;
        int n = e->ops.list_procs(e->ops.ctx, procs_buf, BC_MAX_PROCS);
        char top[300];
        top_consumers(procs_buf, n, 1, top, sizeof top);
        bc_log(e, "WARN", "memory pressure %s. Largest: %s", s.mem_level == BC_MEM_CRIT ? "critical" : "warning", top);
    }
    if (s.mem_level == BC_MEM_NORMAL) e->warn_logged = 0;

    if (!held) {
        emergency_step(e);
        if (over >= e->cfg.cpu_suspend_secs) {
            if (now - e->last_suspend >= 15) { e->last_suspend = now; do_suspend(e); }
        } else if (over >= e->cfg.cpu_throttle_secs && !e->throttled_episode) {
            e->throttled_episode = 1;
            do_throttle(e);
        }
    }

    if (s.disk_free < e->cfg.min_disk_free && notify_ok(e, N_DISK, HOUR)) {
        char msg[120];
        snprintf(msg, sizeof msg, "Only %.1f GB of disk space is free.", (double)s.disk_free / (1024.0 * 1024 * 1024));
        bc_log(e, "WARN", "low disk space: %s", msg);
        e->ops.notify(e->ops.ctx, "Badgr Connect: low disk space", msg);
    }

    if (e->stable_since && now - e->stable_since >= BC_STABLE_SECS && e->n_rec > 0 && now >= e->next_recover)
        recover_step(e);

    if (s.mem_level == BC_MEM_CRIT) e->state = BC_CRITICAL;
    else if (s.mem_level == BC_MEM_WARN || over >= e->cfg.cpu_throttle_secs) e->state = BC_WARNING;
    else if (e->n_rec > 0) e->state = BC_RECOVERING;
    else e->state = BC_NORMAL;

    write_status(e);
}

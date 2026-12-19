#include "connect.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void bc_config_defaults(bc_config *c) {
    memset(c, 0, sizeof *c);
    c->cpu_threshold = 90;
    c->cpu_recover = 70;
    c->cpu_throttle_secs = 30;
    c->cpu_suspend_secs = 60;
    c->recheck_secs = 15;
    c->max_per_hour = 3;
    c->nice_value = 15;
    c->min_hog_cpu = 25;
    c->min_disk_free = 5ULL * 1024 * 1024 * 1024;
}

static char *trim(char *s) {
    while (isspace((unsigned char)*s)) s++;
    char *e = s + strlen(s);
    while (e > s && isspace((unsigned char)e[-1])) *--e = 0;
    return s;
}

static int add_entry(bc_entry *list, int *n, const char *val, int allow_restart) {
    if (*n >= BC_MAX_LIST) return -1;
    char buf[BC_CMD_LEN + BC_NAME_LEN + 8];
    snprintf(buf, sizeof buf, "%s", val);
    char *arrow = strstr(buf, "=>");
    bc_entry *en = &list[*n];
    memset(en, 0, sizeof *en);
    if (arrow) {
        if (!allow_restart) return -1;
        *arrow = 0;
        snprintf(en->restart, sizeof en->restart, "%s", trim(arrow + 2));
    }
    char *name = trim(buf);
    if (!*name || strlen(name) >= BC_NAME_LEN) return -1;
    snprintf(en->name, sizeof en->name, "%s", name);
    (*n)++;
    return 0;
}

static int num(const char *v, double lo, double hi, double *out) {
    char *end;
    double d = strtod(v, &end);
    if (end == v || *end || d < lo || d > hi) return -1;
    *out = d;
    return 0;
}

/* Invalid lines are skipped and reported; defaults stay in place. Returns the
 * number of rejected lines so callers can log them rather than fail silently. */
int bc_config_parse(bc_config *c, const char *text, char *err, size_t errlen) {
    int bad = 0, lineno = 0;
    if (err && errlen) err[0] = 0;
    char *copy = strdup(text);
    if (!copy) return -1;
    char *save = NULL;
    for (char *line = strtok_r(copy, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        lineno++;
        char *hash = strchr(line, '#');
        if (hash) *hash = 0;
        line = trim(line);
        if (!*line) continue;
        char *eq = strchr(line, '=');
        int ok = 0;
        if (eq) {
            *eq = 0;
            char *key = trim(line), *val = trim(eq + 1);
            double d;
            if (!strcmp(key, "cpu_threshold")) ok = !num(val, 50, 100, &d) && ((c->cpu_threshold = d), 1);
            else if (!strcmp(key, "cpu_recover")) ok = !num(val, 10, 99, &d) && ((c->cpu_recover = d), 1);
            else if (!strcmp(key, "cpu_throttle_secs")) ok = !num(val, 10, 3600, &d) && ((c->cpu_throttle_secs = (int)d), 1);
            else if (!strcmp(key, "cpu_suspend_secs")) ok = !num(val, 20, 7200, &d) && ((c->cpu_suspend_secs = (int)d), 1);
            else if (!strcmp(key, "min_disk_free_gb")) ok = !num(val, 0, 100000, &d) && ((c->min_disk_free = (uint64_t)(d * 1024 * 1024 * 1024)), 1);
            else if (!strcmp(key, "protect")) ok = !add_entry(c->protect, &c->n_protect, val, 0);
            else if (!strcmp(key, "suspend")) ok = !add_entry(c->suspend, &c->n_suspend, val, 0);
            else if (!strcmp(key, "stop")) ok = !add_entry(c->stop, &c->n_stop, val, 1);
        }
        if (!ok) {
            bad++;
            if (err && errlen && !err[0]) snprintf(err, errlen, "line %d not understood", lineno);
        }
    }
    free(copy);
    if (c->cpu_suspend_secs <= c->cpu_throttle_secs) c->cpu_suspend_secs = c->cpu_throttle_secs + 30;
    if (c->cpu_recover >= c->cpu_threshold) c->cpu_recover = c->cpu_threshold - 10;
    return bad;
}

int bc_config_load(bc_config *c, const char *path, char *err, size_t errlen) {
    bc_config_defaults(c);
    FILE *f = fopen(path, "r");
    if (!f) return 0; /* no file means defaults */
    char buf[8192];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = 0;
    return bc_config_parse(c, buf, err, errlen);
}

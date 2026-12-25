// Additional filesystem restrictions inside the Bubblewrap namespaces.
// Landlock alone is not a replacement for the mount and network namespaces.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <linux/prctl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/stat.h>
#include <unistd.h>
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
static int add(int rules, const char *path, uint64_t access) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) return errno == ENOENT ? 0 : -1;
    struct landlock_path_beneath_attr rule = { .allowed_access = access, .parent_fd = fd };
    // File rules cannot carry directory-only rights.
    if (fcntl(fd, F_GETFL) < 0) { close(fd); return -1; }
    struct stat st;
    if (fstat(fd, &st) < 0) { close(fd); return -1; }
    if (!S_ISDIR(st.st_mode)) rule.allowed_access &= LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;
    int result = syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(fd); return result;
}
int main(int argc, char **argv) {
    int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (argc == 2 && !strcmp(argv[1], "--probe")) { printf("%d\n", abi < 0 ? 0 : abi); return abi < 3; }
    if (abi < 3 || argc < 5 || strcmp(argv[1], "--workspace")) return 1;
    uint64_t all = (1ULL << 15) - 1;
    struct landlock_ruleset_attr attr = { .handled_access_fs = all };
    int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    if (rules < 0) return 1;
    uint64_t read = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const char *system[] = { "/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/ssl", "/etc/pki", "/proc", "/dev/null", NULL };
    for (int i = 0; system[i]; i++) if (add(rules, system[i], read) < 0) goto fail;
    if (add(rules, argv[2], all) < 0 || add(rules, "/tmp", all) < 0 || add(rules, "/dev/null", LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_FILE) < 0) goto fail;
    int i = 3;
    while (i + 1 < argc && !strcmp(argv[i], "--read")) {
        if (add(rules, argv[i+1], read) < 0) goto fail;
        i += 2;
    }
    if (i + 1 >= argc || strcmp(argv[i], "--")) goto fail;
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 || syscall(SYS_landlock_restrict_self, rules, 0) < 0) goto fail;
    close(rules);
    execv(argv[i+1], &argv[i+1]);
    return 1;
fail:
    close(rules); return 1;
}

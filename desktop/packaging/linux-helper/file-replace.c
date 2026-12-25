#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE (1 << 1)
#endif

static uint64_t number(const char *value) {
    char *end = NULL;
    errno = 0;
    unsigned long long parsed = strtoull(value, &end, 10);
    if (errno || end == value || *end != '\0') return UINT64_MAX;
    return (uint64_t)parsed;
}

int main(int argc, char **argv) {
    if (argc != 5 || argv[1][0] == '\0' || argv[2][0] == '\0' ||
        !strcmp(argv[1], ".") || !strcmp(argv[1], "..") ||
        !strcmp(argv[2], ".") || !strcmp(argv[2], "..") ||
        !strcmp(argv[1], argv[2]) || strchr(argv[1], '/') || strchr(argv[2], '/')) return 1;
    uint64_t dev = number(argv[3]), ino = number(argv[4]);
    if (dev == UINT64_MAX || ino == UINT64_MAX) return 1;
    const int dirfd = 3;
    struct stat directory;
    if (fcntl(dirfd, F_GETFD) < 0 || fstat(dirfd, &directory) < 0 || !S_ISDIR(directory.st_mode)) return 1;
    if (syscall(SYS_renameat2, dirfd, argv[1], dirfd, argv[2], RENAME_EXCHANGE) < 0) return 2;
    struct stat displaced;
    if (fstatat(dirfd, argv[2], &displaced, AT_SYMLINK_NOFOLLOW) < 0) return 3;
    if (!S_ISREG(displaced.st_mode) || (uint64_t)displaced.st_dev != dev ||
        (uint64_t)displaced.st_ino != ino) return 3;
    return 0;
}

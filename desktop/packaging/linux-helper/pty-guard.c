#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 5 || strcmp(argv[1], "--parent") || strcmp(argv[3], "--")) return 2;
    char *end = NULL;
    errno = 0;
    long parent = strtol(argv[2], &end, 10);
    if (errno || !end || *end || parent <= 1 || parent > INT_MAX) return 2;
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != (pid_t)parent) return 3;
    execvp(argv[4], &argv[4]);
    return 4;
}

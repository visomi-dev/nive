#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__x86_64__)
#define PDF_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define PDF_AUDIT_ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported PDF isolation architecture
#endif

#define MIB (1024UL * 1024UL)
#define DENY_SYSCALL(nr) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, nr, 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

static int limit(int resource, rlim_t value) {
    struct rlimit bounds = { value, value };
    return setrlimit(resource, &bounds);
}

int main(int argc, char **argv) {
    if (argc < 2) {
        return 1;
    }

    const pid_t parent = getppid();
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PDF_AUDIT_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
        /* The x32 ABI shares the audit architecture but uses different syscall numbers. */
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
        DENY_SYSCALL(__NR_socket),
        DENY_SYSCALL(__NR_socketpair),
        DENY_SYSCALL(__NR_io_uring_setup),
        DENY_SYSCALL(__NR_pidfd_getfd),
        DENY_SYSCALL(__NR_ptrace),
        DENY_SYSCALL(__NR_process_vm_readv),
        DENY_SYSCALL(__NR_process_vm_writev),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog policy = { sizeof(instructions) / sizeof(*instructions), instructions };
    if (limit(RLIMIT_AS, 1024 * MIB) || limit(RLIMIT_DATA, 384 * MIB)
        || limit(RLIMIT_CORE, 0) || limit(RLIMIT_CPU, 10)
        || prctl(PR_SET_PDEATHSIG, (unsigned long)SIGKILL, 0L, 0L, 0L) || getppid() != parent
        || prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L)
        || prctl(PR_SET_SECCOMP, (unsigned long)SECCOMP_MODE_FILTER, &policy, 0L, 0L)) {
        return 1;
    }

    /* Keep glibc's thread arenas from consuming the child's address-space budget. */
    char *child_env[] = { "MALLOC_ARENA_MAX=2", NULL };
    execve(argv[1], argv + 1, child_env);
    return 1;
}

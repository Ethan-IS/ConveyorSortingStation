#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

enum { MAX_PARCELS = 256, GATE_GRACE_MS = 8000, MAX_LINE = 96 };
typedef enum { NO_PREDICTION, SORT_A, SORT_B, REVIEW } Route;

typedef struct {
    int id;
    bool gate_sensor;
    int64_t scanned_at;
    int64_t deadline;
    Route prediction;
} Parcel;

static Parcel parcels[MAX_PARCELS];

static int64_t now_ms(void) {
    struct timespec clock;
    if (clock_gettime(CLOCK_MONOTONIC, &clock) == -1) {
        perror("monotonic clock");
        exit(EXIT_FAILURE);
    }
    return (int64_t)clock.tv_sec * 1000 + clock.tv_nsec / 1000000;
}

static Parcel *find_parcel(int id) {
    for (size_t i = 0; i < MAX_PARCELS; i++) {
        if (parcels[i].id == id) return &parcels[i];
    }
    return NULL;
}

static void ack(int ticket, const char *outcome) {
    printf("{\"type\":\"ack\",\"ticket\":%d,\"outcome\":\"%s\"}\n", ticket, outcome);
}

static void decide(Parcel *parcel, int64_t time, bool gate_seen) {
    const char *route = "manual";
    const char *reason = "no_result";
    if (!gate_seen) {
        reason = "gate_missing";
    } else if (parcel->prediction == SORT_A || parcel->prediction == SORT_B) {
        route = parcel->prediction == SORT_A ? "a" : "b";
        reason = "matched";
    } else if (parcel->prediction == REVIEW) {
        reason = "unmatched";
    }
    printf("{\"type\":\"decision\",\"id\":%d,\"route\":\"%s\","
           "\"reason\":\"%s\",\"elapsedMs\":%" PRId64 "}\n",
           parcel->id, route, reason, time - parcel->scanned_at);
    *parcel = (Parcel){0};
}

static int next_wait(int64_t time) {
    int wait_ms = -1;
    for (size_t i = 0; i < MAX_PARCELS; i++) {
        Parcel *parcel = &parcels[i];
        if (!parcel->id) continue;
        const int64_t due = parcel->deadline + (parcel->gate_sensor ? GATE_GRACE_MS : 0);
        if (due <= time) {
            decide(parcel, time, !parcel->gate_sensor);
        } else if (wait_ms < 0 || due - time < wait_ms) {
            wait_ms = (int)(due - time);
        }
    }
    return wait_ms;
}

static int number(const char *text) {
    if (!text || *text < '0' || *text > '9') return -1;
    char *end;
    errno = 0;
    long value = strtol(text, &end, 10);
    return errno == 0 && *end == '\0' && value <= INT_MAX ? (int)value : -1;
}

static void handle_command(char *line) {
    char *state;
    const int ticket = number(strtok_r(line, " ", &state));
    const char *operation = strtok_r(NULL, " ", &state);
    const int id = number(strtok_r(NULL, " ", &state));
    const char *argument = strtok_r(NULL, " ", &state);
    const char *extra = strtok_r(NULL, " ", &state);
    if (ticket <= 0) return;
    if (!operation || id <= 0 || strtok_r(NULL, " ", &state)) {
        ack(ticket, "invalid");
        return;
    }

    const int64_t time = now_ms();
    // Close elapsed deadlines before accepting any command, including a result at the boundary.
    next_wait(time);
    Parcel *parcel = find_parcel(id);
    if (strcmp(operation, "scan") == 0) {
        const int budget = number(extra);
        if (!argument || (strcmp(argument, "timer") && strcmp(argument, "sensor")) ||
            budget < 250 || budget > 60000) {
            ack(ticket, "invalid");
        } else if (parcel) {
            ack(ticket, "duplicate");
        } else {
            Parcel *slot = find_parcel(0);
            if (!slot) {
                ack(ticket, "full");
                return;
            }
            *slot = (Parcel){ id, strcmp(argument, "sensor") == 0, time, time + budget, NO_PREDICTION };
            ack(ticket, "registered");
        }
        return;
    }

    if (strcmp(operation, "classify") == 0) {
        const int route = number(argument);
        if (extra || route < SORT_A || route > REVIEW) {
            ack(ticket, "invalid");
        } else if (!parcel || time >= parcel->deadline) {
            ack(ticket, "late");
        } else if (parcel->prediction != NO_PREDICTION) {
            ack(ticket, "duplicate");
        } else {
            parcel->prediction = (Route)route;
            ack(ticket, "accepted");
        }
        return;
    }

    if (strcmp(operation, "gate") == 0 && !argument) {
        if (!parcel) {
            ack(ticket, "missing");
        } else if (!parcel->gate_sensor) {
            ack(ticket, "wrong_mode");
        } else {
            decide(parcel, time, true);
            ack(ticket, "committed");
        }
        return;
    }
    ack(ticket, "invalid");
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
#if defined(__QNXNTO__)
    puts("{\"type\":\"ready\",\"runtime\":\"qnx\"}");
#elif defined(__APPLE__)
    puts("{\"type\":\"ready\",\"runtime\":\"macos\"}");
#else
    puts("{\"type\":\"ready\",\"runtime\":\"posix\"}");
#endif
    struct pollfd input = {.fd = STDIN_FILENO, .events = POLLIN};
    char line[MAX_LINE];
    size_t used = 0;
    bool oversized = false;
    for (;;) {
        int ready = poll(&input, 1, next_wait(now_ms()));
        if (ready == 0 || (ready < 0 && errno == EINTR)) continue;
        if (ready < 0) {
            perror("controller input");
            return EXIT_FAILURE;
        }
        if (input.revents & (POLLERR | POLLNVAL)) return EXIT_FAILURE;
        char chunk[1024];
        const ssize_t count = read(STDIN_FILENO, chunk, sizeof(chunk));
        if (count == 0) return EXIT_SUCCESS;
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) {
            perror("controller read");
            return EXIT_FAILURE;
        }
        for (ssize_t i = 0; i < count; i++) {
            const char byte = chunk[i];
            if (byte == '\n') {
                if (!oversized) {
                    line[used] = '\0';
                    handle_command(line);
                }
                used = 0;
                oversized = false;
            } else if (used < sizeof(line) - 1 && byte != '\0') {
                line[used++] = byte;
            } else {
                oversized = true;
            }
        }
    }
}

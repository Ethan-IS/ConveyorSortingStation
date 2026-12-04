#include <errno.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#ifdef __QNXNTO__
#include <signal.h>
#include <sys/netmgr.h>
#include <sys/neutrino.h>
#endif

enum {
    GATE_WINDOW_MS = 4100,
    TRAVEL_AFTER_GATE_MS = 1300,
    DEFAULT_OFFSET_MS = 1100,
    MIN_OFFSET_MS = -1600,
    MAX_OFFSET_MS = 2200,
    BOX_COUNT = 3,
};

typedef enum { SCAN, GATE, CLASSIFICATION, FINISH } EventKind;

typedef struct {
    int id;
    int scan_ms;
    int gate_ms;
    int result_ms;
    const char *prediction;
    const char *route;
    bool prediction_accepted;
} Box;

typedef struct {
    int due_ms;
    EventKind kind;
    Box *box;
} Event;

typedef struct {
    int64_t start_ns;
#ifdef __QNXNTO__
    int channel;
    int connection;
    timer_t timer;
#endif
} Scheduler;

static int64_t monotonic_ns(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) == -1) {
        perror("clock_gettime");
        exit(EXIT_FAILURE);
    }
    return (int64_t)now.tv_sec * 1000000000 + now.tv_nsec;
}

static struct timespec timespec_from_ns(int64_t ns) {
    return (struct timespec){
        .tv_sec = (time_t)(ns / 1000000000),
        .tv_nsec = (long)(ns % 1000000000),
    };
}

static int start_scheduler(Scheduler *scheduler) {
#ifdef __QNXNTO__
    scheduler->channel = ChannelCreate(0);
    if (scheduler->channel == -1) return -1;

    scheduler->connection = ConnectAttach(ND_LOCAL_NODE, 0, scheduler->channel,
                                          _NTO_SIDE_CHANNEL, 0);
    if (scheduler->connection == -1) {
        const int failure = errno;
        ChannelDestroy(scheduler->channel);
        errno = failure;
        return -1;
    }

    struct sigevent notification;
    SIGEV_PULSE_INIT(&notification, scheduler->connection, SIGEV_PULSE_PRIO_INHERIT,
                     _PULSE_CODE_MINAVAIL, 0);
    if (timer_create(CLOCK_MONOTONIC, &notification, &scheduler->timer) == -1) {
        const int failure = errno;
        ConnectDetach(scheduler->connection);
        ChannelDestroy(scheduler->channel);
        errno = failure;
        return -1;
    }
#endif
    scheduler->start_ns = monotonic_ns();
    return 0;
}

static void stop_scheduler(Scheduler *scheduler) {
#ifdef __QNXNTO__
    timer_delete(scheduler->timer);
    ConnectDetach(scheduler->connection);
    ChannelDestroy(scheduler->channel);
#else
    (void)scheduler;
#endif
}

static int wait_until(const Scheduler *scheduler, int due_ms) {
    const int64_t deadline_ns = scheduler->start_ns + (int64_t)due_ms * 1000000;
    int64_t remaining_ns;
    while ((remaining_ns = deadline_ns - monotonic_ns()) > 0) {
#ifdef __QNXNTO__
        const struct itimerspec target = { .it_value = timespec_from_ns(deadline_ns) };
        if (timer_settime(scheduler->timer, TIMER_ABSTIME, &target, NULL) == -1) {
            return -1;
        }
        struct _pulse pulse;
        int received;
        do {
            received = MsgReceivePulse(scheduler->channel, &pulse, sizeof(pulse), NULL);
        } while (received == -1 && errno == EINTR);
        if (received == -1) return -1;
#else
        const struct timespec delay = timespec_from_ns(remaining_ns);
        if (nanosleep(&delay, NULL) == -1 && errno != EINTR) return -1;
#endif
    }
    return 0;
}

static int compare_events(const void *left_ptr, const void *right_ptr) {
    const Event *left = left_ptr;
    const Event *right = right_ptr;
    if (left->due_ms != right->due_ms) return left->due_ms - right->due_ms;
    // At a tie, the gate closes before the classification is considered.
    return (int)left->kind - (int)right->kind;
}

static void emit(const char *kind, int64_t t_ms, const Event *event, const char *route) {
    printf("{\"kind\":\"%s\",\"t_ms\":%" PRId64 ",\"box\":%d,\"scheduled_ms\":%d",
           kind, t_ms, event->box->id, event->due_ms);
    if (route != NULL) printf(",\"route\":\"%s\"", route);
    puts("}");
}

int main(int argc, char **argv) {
    long offset_ms = DEFAULT_OFFSET_MS;
    if (argc == 2) {
        char *end;
        errno = 0;
        offset_ms = strtol(argv[1], &end, 10);
        if (errno != 0 || end == argv[1] || *end != '\0' ||
            offset_ms < MIN_OFFSET_MS || offset_ms > MAX_OFFSET_MS) {
            fprintf(stderr, "Box 02 offset must be an integer from %d to %d ms.\n",
                    MIN_OFFSET_MS, MAX_OFFSET_MS);
            return EXIT_FAILURE;
        }
    } else if (argc > 2) {
        fprintf(stderr, "Usage: %s [box-02-offset-ms]\n", argv[0]);
        return EXIT_FAILURE;
    }

    Box boxes[BOX_COUNT] = {
        { .id = 1, .scan_ms = 0, .result_ms = 1600, .prediction = "a" },
        { .id = 2, .scan_ms = 1500, .result_ms = 1500 + GATE_WINDOW_MS + (int)offset_ms,
          .prediction = "a" },
        { .id = 3, .scan_ms = 3000, .result_ms = 4700, .prediction = "b" },
    };
    Event events[BOX_COUNT * 3 + 1];
    int index = 0;
    int finish_ms = 0;
    for (int i = 0; i < BOX_COUNT; i++) {
        Box *box = &boxes[i];
        box->gate_ms = box->scan_ms + GATE_WINDOW_MS;
        events[index++] = (Event){ box->scan_ms, SCAN, box };
        events[index++] = (Event){ box->gate_ms, GATE, box };
        events[index++] = (Event){ box->result_ms, CLASSIFICATION, box };
        if (finish_ms < box->gate_ms + TRAVEL_AFTER_GATE_MS) {
            finish_ms = box->gate_ms + TRAVEL_AFTER_GATE_MS;
        }
        if (finish_ms < box->result_ms + 500) finish_ms = box->result_ms + 500;
    }
    events[index++] = (Event){ finish_ms, FINISH, NULL };
    qsort(events, (size_t)index, sizeof(events[0]), compare_events);

    setvbuf(stdout, NULL, _IOLBF, 0);
    Scheduler scheduler;
    if (start_scheduler(&scheduler) == -1) {
        perror("start scheduler");
        return EXIT_FAILURE;
    }
#if defined(__QNXNTO__)
    const char *runtime = "qnx";
#elif defined(__APPLE__)
    const char *runtime = "macos";
#else
    const char *runtime = "posix";
#endif
    printf("{\"kind\":\"start\",\"runtime\":\"%s\",\"gate_window_ms\":%d,"
           "\"after_gate_ms\":%d,\"finish_ms\":%d,\"boxes\":[",
           runtime, GATE_WINDOW_MS, TRAVEL_AFTER_GATE_MS, finish_ms);
    for (int i = 0; i < BOX_COUNT; i++) {
        const Box *box = &boxes[i];
        printf("%s{\"id\":%d,\"scan_ms\":%d,\"gate_ms\":%d}",
               i == 0 ? "" : ",", box->id, box->scan_ms, box->gate_ms);
    }
    puts("]}");

    for (int i = 0; i < index; i++) {
        const Event *event = &events[i];
        if (wait_until(&scheduler, event->due_ms) == -1) {
            perror("wait for event");
            stop_scheduler(&scheduler);
            return EXIT_FAILURE;
        }
        const int64_t elapsed = (monotonic_ns() - scheduler.start_ns) / 1000000;
        Box *box = event->box;
        switch (event->kind) {
        case SCAN:
            emit("scan", elapsed, event, NULL);
            break;
        case GATE:
            box->route = box->prediction_accepted ? box->prediction : "manual";
            emit("route", elapsed, event, box->route);
            break;
        case CLASSIFICATION: {
            // The replay is resolved by box ID and a late result cannot revise its route.
            const bool usable = box->route == NULL && elapsed < box->gate_ms;
            box->prediction_accepted = usable;
            emit(usable ? "result" : "late", elapsed, event, box->prediction);
            break;
        }
        case FINISH:
            printf("{\"kind\":\"finish\",\"t_ms\":%" PRId64 "}\n", elapsed);
            break;
        }
    }
    stop_scheduler(&scheduler);
    return EXIT_SUCCESS;
}

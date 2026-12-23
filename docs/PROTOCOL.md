# Wire protocol

WebSocket, JSON text frames, one socket per player.
Server pushes a full snapshot 20 times per second while a race is running.

## Client → Server

| `t` | Payload | Meaning |
|---|---|---|
| `create` | `name` | Create a room, you become the host |
| `join` | `code`, `name` | Join an existing room |
| `ready` | `value` (bool) | Mark yourself ready; when everybody is ready the host auto-starts |
| `start` | – | Host only: start the countdown immediately |
| `s` | `x`, `y`, `h`, `v`, `lap`, `p` | Your car state (throttled to 25/s server side) |
| `ping` | `at` | Latency probe, server answers `pong` |

## Server → Client

| `t` | Payload | Meaning |
|---|---|---|
| `hello` | `server`, `maxPlayers`, `laps`, `tickHz` | Sent right after the socket opens |
| `joined` | `code`, `you`, `state`, `players` | Room joined; `you` is your player id |
| `lobby` | `players`, `state` | Roster changed |
| `left` | `id`, `host`, `players` | A player disconnected |
| `countdown` | `startsAt` (epoch ms), `laps` | Race starts in a few seconds |
| `go` | `at` | Race is live |
| `snap` | `at`, `players[]` | Position snapshot, 20 Hz |
| `results` | `results[]` | Final order, then the room returns to the lobby after 6 s |
| `error` | `msg` | Human readable problem (`Room not found`, `Room is full`, ...) |
| `pong` | `at` | Answer to `ping` |

### `players[]` entry

```json
{ "id": 3, "name": "Rahul", "color": 2, "carIndex": 2,
  "ready": true, "lap": 2, "progress": 4180,
  "finished": false, "host": false }
```

### `snap.players[]` entry

```json
{ "id": 3, "x": 812.4, "y": -318.7, "h": 1.57, "v": 431,
  "lap": 2, "p": 4180, "finished": false }
```

## Rules the server enforces

* Maximum **6 players** per room, **one room per socket**.
* Room codes are 5 characters from an unambiguous alphabet (no `O/0`, `I/1`).
* A room only accepts joins while its state is `lobby`.
* A lap counter may only increase by **one** per message — no teleporting to the
  final lap.
* Reported speed is clamped to the game's top speed, so a modified client cannot
  outrun everybody.
* More than 45 messages per second from one socket are ignored (flood guard).
* Rooms with no activity for 30 minutes are closed.
* Empty rooms are deleted immediately.

## Timing

* Snapshot tick: **20 Hz** (50 ms).
* Countdown: **4 s**, started by the host (`start`) or automatically when every
  player is ready.
* Race: **3 laps**. The room returns to the lobby 6 s after the results.

## Client side interpolation

The client keeps a small buffer of snapshots and renders remote cars ~110 ms in
the past, interpolating between the two nearest snapshots. That hides jitter and
keeps cars smooth on a 4G connection. The local car is never interpolated — it is
simulated locally and its state is only sent to the server.

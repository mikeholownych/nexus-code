# D144 · Startup quit

Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `63dcf0f6dffddb4c406ac4388c9c8c4d85678b10`. Same [build and PTY fixture](../../D143/attempt-1/README.md). Run /quit followed by Enter before releasing session.state. Capture all commands, process exit and stty settings. Schedule cleanup input 1.7 seconds after readiness.

- Base failed the bounded-exit oracle. The sidecar received one shutdown but the terminal was still running at cleanup. It returned 0 only after cleanup input, about 1.78 seconds after readiness.
- Fixed binary sent exactly one shutdown and exited 0 about 0.42 seconds after readiness, before cleanup. Terminal modes matched their original settings.
- Ready-first control exited 0 before cleanup and sent exactly one shutdown on each build. No prompt or extra protocol write in either order. No workspace edits.

The permanent PTY test checks both orders and enforces a three-second bound after shutdown. Clippy and compilation passed. Automated execution, independent review, merge CI and installed acceptance remain open.

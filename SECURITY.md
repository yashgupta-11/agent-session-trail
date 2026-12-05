# Security

## Supported versions

Security fixes are made for the latest 0.x release of agent-session-trail.

## Reporting a vulnerability

Report a security issue through GitHub's private vulnerability reporting on the repository at https://github.com/yashgupta-11/agent-session-trail. Open the Security tab and select "Report a vulnerability". Reports submitted there are read by the maintainer.

Do not attach real session files to a report. Session files hold private code, secrets and conversations. A hand-made file that shows the problem is enough to reproduce it and verify a fix.

## What counts and what does not

The following count as security issues in agent-session-trail:

- A session file or database that makes the library crash, hang, exhaust memory, write anywhere other than its own cache, or put terminal control sequences on the screen. The `-wal` and `-shm` files that SQLite itself creates beside a database in the cases the README describes are not such a write.
- Anything that makes the library change or lock an agent's files.
- A published npm package that differs from the repository.

Wrong token counts or a misread format do not count as security issues. Those are ordinary bugs and belong on the public issue tracker at https://github.com/yashgupta-11/agent-session-trail/issues.


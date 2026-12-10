# The connection alarm says what it is doing

The alarm that used to print only «Reconnecting…» with a spinner now names the real phase (first connection, connection lost, server unreachable after 10 s, server restarting, catching up step N of 3), the time since the loss, the attempt number and the seconds to the next one, with a «retry now» button. The server announces a graceful shutdown with a new `server:restarting` frame, and a resync that lands on a different server version names it. Progress is counted only for the resync, the one phase with a known total. Also fixes the offline timer, which every failed attempt re-armed so «offline» was never reached with a backoff under 10 s.

State of the art: Slack and Discord show a top banner with «Connecting…/Reconnecting in Ns» and a retry link; Linear shows a quiet offline pill. This follows Slack's countdown plus retry, in the existing transport band. Spec: CONNECTION-PROGRESS-01.

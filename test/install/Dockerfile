# A bare Ubuntu 24.04 server for test/install/run: systemd, sshd and nothing else.
FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv dbus openssh-server sudo git curl >/dev/null
CMD ["/lib/systemd/systemd"]

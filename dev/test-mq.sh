#!/usr/bin/env bash
# Throwaway RabbitMQ, the version of the platform, for "npm run test:broker". The test user "hosting" gets the rights it has on the server: it may create nothing.
#   dev/test-mq.sh        start        dev/test-mq.sh stop        dev/test-mq.sh topic        sets what it may send; RabbitMQ forgets that with the exchange
set -euo pipefail
E=${CONTAINER_ENGINE:-podman}
ctl() { "$E" exec -u rabbitmq hosting-test-mq rabbitmqctl -q "$@" >/dev/null; }
case "${1:-start}" in
  stop) "$E" stop -t 1 hosting-test-mq >/dev/null; exit;;
  topic) ctl set_topic_permissions -p / hosting crisper.events '^rental\.state_changed$' '^$'; exit;;
esac
"$E" container inspect hosting-test-mq >/dev/null 2>&1 || "$E" run -d --rm --name hosting-test-mq --tmpfs /var/lib/rabbitmq --memory 512m \
  -e RABBITMQ_DEFAULT_USER=admin -e RABBITMQ_DEFAULT_PASS=test -p 127.0.0.1:54339:5672 \
  docker.io/library/rabbitmq:4.4.2-alpine@sha256:8080b109cf21c965a4bc0015e93b1b64c07f435b1586a959990f7de742934b43 >/dev/null
for _ in $(seq 90); do "$E" exec -u rabbitmq hosting-test-mq rabbitmq-diagnostics -q check_port_connectivity >/dev/null 2>&1 && break; sleep 1; done
ctl add_user hosting test 2>/dev/null || true
ctl set_permissions -p / hosting '^$' '^crisper\.events$' '^$'
echo "ready: TEST_AMQP_HOST=127.0.0.1:54339 (the default)"

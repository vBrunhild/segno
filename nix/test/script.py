import json
import shlex
import uuid

SERVER = "http://127.0.0.1:4747"
API = f"{SERVER}/runs"
AUTHORIZATION = "Authorization: Bearer a-token-for-the-tests"


def import_image(directory: str) -> str:
    return machine.succeed(f"segno-vmd import {directory}").strip()


def deploy(program: str) -> None:
    machine.succeed(
        f"jq --raw-input --slurp '{{code: .}}' {program} > /tmp/deploy.json",
        f"curl --silent --show-error --fail-with-body -H '{AUTHORIZATION}' "
        f"-H 'Content-Type: application/json' --data-binary @/tmp/deploy.json {SERVER}/workflows/deploy",
    )


def submit(workflow: str, payload: dict) -> str:
    submission = {
        "requestId": str(uuid.uuid4()),
        "workflow": workflow,
        "source": "test",
        "input": payload,
        "again": False,
    }
    machine.succeed(f"cat > /tmp/submission.json <<'EOF'\n{json.dumps(submission)}\nEOF")
    answer = machine.succeed(
        f"curl --silent --show-error --fail-with-body -H '{AUTHORIZATION}' "
        f"-H 'Content-Type: application/json' -d @/tmp/submission.json {API}/"
    )
    return json.loads(answer)["run"]["id"]


def ended_run(run: str) -> dict:
    get = f"curl --silent --fail -H '{AUTHORIZATION}' {API}/{run}"
    ended = 'select(.status | IN("succeeded", "failed", "cancelled"))'
    return json.loads(machine.wait_until_succeeds(f"{get} | jq --exit-status '{ended}'", timeout=300))


def as_owner(command: str) -> str:
    return f"su --login ada --command {shlex.quote(command)}"


def segno(command: str) -> str:
    # Bun reads a .env by default, and this one has a wrong address.
    return machine.succeed(
        as_owner(f"cd project && SEGNO_TOKEN=a-token-for-the-tests segno {command}")
    )


WORKFLOW = """
import { Effect, Schema } from "effect";
import { defineWorkflow } from "segno";

export default defineWorkflow({
  name: "Hello",
  description: "Greets a person",
  input: Schema.Struct({ person: Schema.String }),
  output: Schema.String,
  sameWork: ({ person }) => person,
  run: ({ person }) => Effect.succeed("Hello " + person),
});
"""

machine.wait_for_unit("segno-vmd.service")
machine.wait_for_unit("user@1000.service")
machine.succeed(as_owner("podman load --input /etc/postgres-image"), timeout=600)

image = import_image("/etc/vm-image/")
machine.succeed(
    "cp -rL /etc/vm-image /var/lib/other-image",
    "chmod -R u+w /var/lib/other-image",
    "jq '.memoryMib = 1023' /etc/vm-image/image.json > /var/lib/other-image/image.json",
)
other_image = import_image("/var/lib/other-image")

with subtest("the real service answers like the fake one"):
    machine.succeed(
        "runuser -u ada -- bun --no-install "
        f"/etc/segno/check-service.js {image} {other_image}",
        timeout=300,
    )

with subtest("a run keeps its files when its worker or its VM stops"):
    images = json.dumps({"test": image})
    machine.succeed(f"cat > /run/segno-images <<'EOF'\nSEGNO_VM_IMAGES='{images}'\nEOF")
    machine.succeed("systemctl --user --machine ada@ start segno.service")
    # The port opens before the API is ready. Until then, the answer is 503.
    machine.wait_until_succeeds(f"curl --silent --fail -H '{AUTHORIZATION}' {API}/", timeout=60)

    deploy("/etc/segno/worker.js")
    run_id = submit("tests/SurviveStops", {"log": "/home/ada/log"})
    run = ended_run(run_id)

    assert run["status"] == "succeeded", run
    assert run["result"] == {"afterWorkerStop": "saved\n", "afterVmStop": "saved\n"}, run
    machine.succeed("test $(wc -l < /home/ada/log) = 2")

with subtest("an ended run leaves no VM"):
    machine.wait_until_fails("pgrep -x firecracker", timeout=30)

with subtest("the server deletes the disks of a run that succeeded"):
    disks = "/var/lib/segno-vmd/vms"
    machine.wait_until_fails(f"test -e {disks}/{run_id}-main", timeout=120)
    # The disks of the first subtest belong to no run. They show that the path is right.
    machine.succeed(f"test -e {disks}/contract")

with subtest("only the owner reaches the database"):
    machine.fail("ss --listening --tcp --numeric | grep 5432")
    socket = "/run/user/1000/segno/postgres/.s.PGSQL.5432"
    machine.succeed(f"test -S {socket}")
    machine.fail(f"runuser -u nobody -- test -e {socket}")

with subtest("the database keeps its data after a restart"):
    machine.succeed("systemctl --user --machine ada@ restart segno-postgres.service", timeout=120)
    machine.succeed("journalctl _UID=1000 --grep 'database system is shut down'")
    machine.fail("journalctl _UID=1000 --grep 'was not properly shut down'")
    machine.wait_until_succeeds(
        f"curl --silent --fail -H '{AUTHORIZATION}' {API}/{run_id}", timeout=60
    )

with subtest("the installed server has the board"):
    machine.succeed(f"curl --silent --fail {SERVER}/board.js > /dev/null")

with subtest("the owner checks, deploys and runs a workflow from the terminal"):
    directory = "/home/ada/.local/share/segno/repositories/examples/workflows/Hello"
    machine.succeed(
        as_owner(f"mkdir -p {directory} project && echo SEGNO_URL=http://127.0.0.1:1 > project/.env"),
        f"cat > {directory}/main.ts <<'EOF'\n{WORKFLOW}\nEOF",
    )

    assert "examples/Hello has no errors" in segno("check Hello")
    assert "examples/Hello is live" in segno("deploy Hello")

    started = segno("""submit Hello '{"person": "Ada"}'""")
    [run_line] = [line for line in started.splitlines() if line.startswith("Run:")]
    ended_run(run_line.split()[1])
    assert "Hello Ada" in segno(f"status {run_line.split()[1]}")

with subtest("the installed program can use the keyring"):
    # The keyring is empty and unlocked.
    status = (
        "export XDG_RUNTIME_DIR=$(mktemp -d); "
        "printf password | gnome-keyring-daemon --unlock --components=secrets > /dev/null; "
        "segno status 2>&1"
    )
    session = f"dbus-run-session --config-file=/etc/dbus-session.conf -- sh -c {shlex.quote(status)}"
    output = machine.fail(as_owner(session))
    assert "segno setup" in output, output
    assert "Cannot read" not in output, output
import json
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


machine.wait_for_unit("segno-vmd.service")
machine.wait_for_unit("postgresql.target")

image = import_image("/etc/vm-image/")
machine.succeed(
    "cp -rL /etc/vm-image /var/lib/other-image",
    "chmod -R u+w /var/lib/other-image",
    "jq '.memoryMib = 1023' /etc/vm-image/image.json > /var/lib/other-image/image.json",
)
other_image = import_image("/var/lib/other-image")

with subtest("the real service answers like the fake one"):
    machine.succeed(
        "runuser -u segno -- bun --no-install "
        f"/etc/segno/check-service.js {image} {other_image}",
        timeout=300,
    )

with subtest("a run keeps its files when its worker or its VM stops"):
    images = json.dumps({"test": image})
    machine.succeed(f"cat > /run/segno-images <<'EOF'\nSEGNO_VM_IMAGES='{images}'\nEOF")
    machine.succeed("systemctl start segno.service")
    # The port opens before the API is ready. Until then, the answer is 503.
    machine.wait_until_succeeds(f"curl --silent --fail -H '{AUTHORIZATION}' {API}/", timeout=60)

    deploy("/etc/segno/worker.js")
    run_id = submit("tests/SurviveStops", {"log": "/home/segno/log"})
    run = ended_run(run_id)

    assert run["status"] == "succeeded", run
    assert run["result"] == {"afterWorkerStop": "saved\n", "afterVmStop": "saved\n"}, run
    machine.succeed("test $(wc -l < /home/segno/log) = 2")

with subtest("an ended run leaves no VM"):
    machine.wait_until_fails("pgrep -x firecracker", timeout=30)

with subtest("the server deletes the disks of a run that succeeded"):
    disks = "/var/lib/segno-vmd/vms"
    machine.wait_until_fails(f"test -e {disks}/{run_id}-main", timeout=120)
    # The disks of the first subtest belong to no run. They show that the path is right.
    machine.succeed(f"test -e {disks}/contract")

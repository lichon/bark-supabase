"""Sign a caller-supplied activation-info plist with Apple's apsd signer.

Two stages, reported independently:

* static — ``ApplePushService.framework/apsd`` links into a plain host process.
* sign — apsd signs the supplied ``activation-info`` (needs the bundled agent,
  ``.github/scripts/apsd-agent.js``).

The device identity and CSR inside the plist are the caller's: nothing here
inspects the host or builds activation-info. With ``--json`` the signature and
certificate chain are written for the ``apns-device`` Edge Function to read from
the workflow artifact. Never talks to Apple: submitting the signature to
``albert.apple.com`` is skipped on purpose. Needs root (Frida injection) on
macOS.

    sudo python probe_apsd.py --activation-info activation-info.plist \\
        [--agent apsd-agent.js] [--json signature.json]
"""

from __future__ import annotations

import argparse
import base64
import json
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

# Run in the injected host, which has apsd.framework dlopen()ed. Deliberately
# bridge-free (Frida 17 has no global `ObjC`); the ObjC surface is exercised by
# the agent in the `sign` stage.
PROBE_JS = """
rpc.exports = {
    describe() {
        const module = Process.findModuleByName("apsd");
        return JSON.stringify({ module: module === null ? null : module.path });
    },
};
"""


def describe_certificate(certificate) -> str:
    from cryptography.hazmat.primitives import hashes

    valid_from = certificate.not_valid_before_utc
    valid_to = certificate.not_valid_after_utc
    return (
        f"{certificate.subject.rfc4514_string()} "
        f"| issuer {certificate.issuer.rfc4514_string()} "
        f"| serial {certificate.serial_number:x} "
        f"| valid {valid_from:%Y-%m-%d}..{valid_to:%Y-%m-%d} "
        f"| sha256 {certificate.fingerprint(hashes.SHA256()).hex()}"
    )


def split_der_chain(blob: bytes) -> list[bytes]:
    """Apple hands back the certificate chain as concatenated DER SEQUENCEs."""
    chunks: list[bytes] = []
    offset = 0
    while offset < len(blob):
        if blob[offset] != 0x30:
            raise ValueError(f"expected a DER SEQUENCE at offset {offset}")
        start = offset
        offset += 1
        length = blob[offset]
        offset += 1
        if length & 0x80:
            count = length & 0x7F
            length = int.from_bytes(blob[offset : offset + count], "big")
            offset += count
        offset += length
        if offset > len(blob):
            raise ValueError("DER SEQUENCE runs past the end of the blob")
        chunks.append(blob[start:offset])
    return chunks


def print_chain(label: str, blob: bytes) -> int:
    """Print every certificate in a DER chain; returns how many there were."""
    from cryptography import x509

    print(f"{label}: {len(blob)} bytes", flush=True)
    try:
        certificates = [
            x509.load_der_x509_certificate(der) for der in split_der_chain(blob)
        ]
    except Exception as exc:  # noqa: BLE001 - the raw blob is the fallback
        print(f"  not a DER chain ({exc}); base64: {base64.b64encode(blob).decode()}", flush=True)
        return 0
    for index, certificate in enumerate(certificates, 1):
        print(f"  [{index}] {describe_certificate(certificate)}", flush=True)
    return len(certificates)


def run_stage(name: str, step: Callable[[], str]) -> bool:
    try:
        print(f"{name}: OK - {step()}", flush=True)
        return True
    except Exception as exc:  # noqa: BLE001 - any failure is a result here
        print(f"{name}: FAIL - {exc}", flush=True)
        return False


# Apple's push/identity code, dlopen()ed into our own process so the signer can
# be driven there instead of inside the system's platform-signed daemons. These
# paths are resolved by dyld, not stat()ed: on recent macOS most of them exist
# only inside the dyld shared cache and have no file on disk.
DAEMONS = [
    "/System/Library/Frameworks/CFNetwork.framework/CFNetwork",
    "/System/Library/PrivateFrameworks/ApplePushService.framework/apsd",
    (
        "/System/Library/PrivateFrameworks/IDS.framework/identityservicesd.app"
        "/Contents/MacOS/identityservicesd"
    ),
]
CORE_FOUNDATION = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"


def serve() -> int:
    """Internal mode: become the injectable host, then idle on a run loop."""
    import ctypes

    for path in DAEMONS:
        try:
            ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
        except OSError as exc:
            print(f"cannot load {path}: {exc}", file=sys.stderr, flush=True)
            return 1
    print("ready", flush=True)
    ctypes.CDLL(CORE_FOUNDATION).CFRunLoopRun()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--serve", action="store_true", help="internal: load the daemons and idle"
    )
    parser.add_argument(
        "--activation-info",
        type=Path,
        help="the activation-info plist to sign",
    )
    parser.add_argument("--agent", type=Path, help="bundled apsd-agent.js")
    parser.add_argument(
        "--json", type=Path, help="write the signature and chain as JSON"
    )
    args = parser.parse_args()
    if args.serve:
        return serve()
    if args.activation_info is None:
        parser.error("--activation-info is required")

    import frida

    body = args.activation_info.read_bytes()
    print(f"activation-info: {len(body)} bytes", flush=True)

    host = subprocess.Popen(
        [sys.executable, "-I", str(Path(__file__).resolve()), "--serve"],
        stdout=subprocess.PIPE,
        text=True,
    )
    failures = 0
    try:
        if host.stdout is None or host.stdout.readline().strip() != "ready":
            print("static: FAIL - host process did not load the daemon frameworks", flush=True)
            return 1

        try:
            session = frida.attach(host.pid)
            probe = session.create_script(PROBE_JS)
            probe.load()
            described = json.loads(probe.exports_sync.describe())
        except Exception as exc:  # noqa: BLE001 - injection failure is a result
            print(f"static: FAIL - cannot instrument the host process: {exc}", flush=True)
            return 1

        signed: dict[str, bytes] = {}

        def static() -> str:
            if described["module"] is None:
                raise RuntimeError("apsd's Mach-O is not loaded in the host process")
            return f"apsd loaded from {described['module']}"

        def sign() -> str:
            if args.agent is None:
                raise RuntimeError("no agent built, cannot sign")
            agent = session.create_script(args.agent.read_text())
            agent.load()
            result = agent.exports_sync.sign(base64.b64encode(body).decode())
            signed["signature"] = base64.b64decode(result["signature"])
            signed["chain"] = base64.b64decode(result["certificate_chain"])

            print("-- apsd signature --", flush=True)
            print(f"bytes: {len(signed['signature'])}", flush=True)
            print(f"base64: {result['signature']}", flush=True)
            print("-- apsd certificate chain --", flush=True)
            count = print_chain("chain", signed["chain"])
            return (
                f"signature {len(signed['signature'])} bytes, "
                f"chain {len(signed['chain'])} bytes ({count} certificates)"
            )

        failures += 0 if run_stage("static", static) else 1
        failures += 0 if run_stage("sign", sign) else 1
    finally:
        host.terminate()

    print(f"verdict: {'signed' if failures == 0 else 'failed'}", flush=True)
    if args.json is not None and failures == 0:
        args.json.write_text(
            json.dumps(
                {
                    "signature": base64.b64encode(signed["signature"]).decode("ascii"),
                    "certificate_chain": base64.b64encode(signed["chain"]).decode("ascii"),
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

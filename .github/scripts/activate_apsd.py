"""Sign or activate an APNs identity with Apple's apsd on macOS.

Two modes:

* ``sign`` (default) — signs a caller-supplied activation-info plist and writes
  the apsd signature and certificate chain. No Apple service is contacted.
* ``activate`` — builds the activation-info for a caller-supplied UDID, signs
  it, submits it to albert.apple.com, and writes the CSR private key plus
  Albert's full response.

Two stages in both modes, reported independently:

* static — ``ApplePushService.framework/apsd`` links into a plain host process.
* sign / activate — apsd signs, then (activate only) Albert activates.

Needs root (Frida injection) on macOS.

    sudo python activate_apsd.py --mode sign --activation-info info.plist \\
        [--agent apsd-agent.js] [--json result.json]
    sudo python activate_apsd.py --mode activate --udid <udid> --agent apsd-agent.js \\
        --json result.json
"""

from __future__ import annotations

import argparse
import base64
import json
import plistlib
import re
import subprocess
import sys
import uuid
from collections.abc import Callable
from pathlib import Path

# Run in the injected host, which has apsd.framework dlopen()ed. Deliberately
# bridge-free (Frida 17 has no global `ObjC`); the ObjC surface is exercised by
# the agent in the signing stage.
PROBE_JS = """
rpc.exports = {
    describe() {
        const module = Process.findModuleByName("apsd");
        return JSON.stringify({ module: module === null ? null : module.path });
    },
};
"""

ALBERT_URL = "https://albert.apple.com/deviceservices/deviceActivation?device=MacOS"
UDID_PATTERN = re.compile(r"[A-Za-z0-9-]{8,64}")


def sysctl(name: str) -> str:
    return subprocess.run(
        ["sysctl", "-n", name], capture_output=True, text=True, check=False
    ).stdout.strip()


def io_platform(key: str) -> str:
    out = subprocess.run(
        ["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    match = re.search(rf'"{key}"\s*=\s*"?([^"\n]+)"?', out)
    return match.group(1).strip() if match else ""


def device_identity(udid: str) -> dict[str, str]:
    """The runner's Mac identity, with the caller's UDID."""
    return {
        "hardware_version": sysctl("hw.model") or "Mac14,2",
        "software_version": sysctl("kern.osproductversion") or "15.0",
        "software_build_id": sysctl("kern.osversion") or "24A335",
        "serial_number": io_platform("IOPlatformSerialNumber") or "WindowSerial",
        "unique_device_id": udid,
    }


def certificate_request(key) -> bytes:
    """CSR for the push key, shaped like the one pypush sends to Albert."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.x509.oid import NameOID

    request = x509.CertificateSigningRequestBuilder().subject_name(
        x509.Name(
            [
                x509.NameAttribute(NameOID.COUNTRY_NAME, "US"),
                x509.NameAttribute(NameOID.STATE_OR_PROVINCE_NAME, "CA"),
                x509.NameAttribute(NameOID.LOCALITY_NAME, "Cupertino"),
                x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Apple Inc."),
                x509.NameAttribute(NameOID.ORGANIZATIONAL_UNIT_NAME, "iPhone"),
                x509.NameAttribute(NameOID.COMMON_NAME, str(uuid.uuid4())),
            ]
        )
    )
    return request.sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM)


def activation_info(device: dict[str, str]) -> tuple[bytes, str]:
    """The activation-info plist and the PKCS#8 PEM of its CSR key."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=1024)
    body = plistlib.dumps(
        {
            "ActivationRandomness": str(uuid.uuid4()),
            "ActivationState": "Unactivated",
            "BuildVersion": device["software_build_id"],
            "DeviceCertRequest": certificate_request(key),
            "DeviceClass": "MacOS",
            "ProductType": device["hardware_version"],
            "ProductVersion": device["software_version"],
            "SerialNumber": device["serial_number"],
            "UniqueDeviceID": device["unique_device_id"],
        }
    )
    key_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("ascii")
    return body, key_pem


def albert_activate(body: bytes, signature: bytes, chain: bytes) -> tuple[int, str]:
    """Submits the apsd-signed activation-info to Albert and returns its response."""
    import httpx

    payload = plistlib.dumps(
        {
            "ActivationInfoComplete": True,
            "ActivationInfoXML": body,
            "FairPlayCertChain": chain,
            "FairPlaySignature": signature,
        }
    ).decode("utf-8")
    response = httpx.post(
        ALBERT_URL,
        data={"activation-info": payload},
        timeout=60.0,
    )
    return response.status_code, response.text


def albert_error(text: str) -> str | None:
    if "<Protocol>" in text:
        return None
    match = re.search(r"<b>(.*?)</b>", text, re.S)
    if match is not None:
        return match.group(1).strip()
    return text.strip()[:300] or "empty Albert response"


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


def run_stage(name: str, step: Callable[[], str]) -> str | None:
    """Runs a stage; returns its error message, or None on success."""
    try:
        print(f"{name}: OK - {step()}", flush=True)
        return None
    except Exception as exc:  # noqa: BLE001 - any failure is a result here
        print(f"{name}: FAIL - {exc}", flush=True)
        return str(exc)


def write_result(path: Path | None, result: dict[str, object]) -> None:
    if path is not None:
        path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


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
        "--mode", choices=("sign", "activate"), default="sign", help="sign or activate"
    )
    parser.add_argument(
        "--activation-info", type=Path, help="activation-info plist (sign mode)"
    )
    parser.add_argument("--udid", help="UDID to activate (activate mode)")
    parser.add_argument("--agent", type=Path, help="bundled apsd-agent.js")
    parser.add_argument("--json", type=Path, help="write the result as JSON")
    args = parser.parse_args()
    if args.serve:
        return serve()

    if args.mode == "sign":
        if args.activation_info is None:
            parser.error("--activation-info is required in sign mode")
    else:
        if args.udid is None:
            parser.error("--udid is required in activate mode")
        udid = args.udid.strip()
        if not UDID_PATTERN.fullmatch(udid):
            parser.error("--udid must be 8-64 alphanumeric or hyphen characters")

    result: dict[str, object] = {
        "mode": args.mode,
        "signature": None,
        "certificate_chain": None,
        "private_key": None,
        "albert_status": None,
        "albert_response": None,
        "error": None,
    }

    try:
        if args.mode == "sign":
            body = args.activation_info.read_bytes()
            print(f"activation-info: {len(body)} bytes", flush=True)
        else:
            device = device_identity(udid)
            body, private_key_pem = activation_info(device)
            result["private_key"] = private_key_pem
            print(
                f"identity: {device['hardware_version']} {device['software_version']} "
                f"({device['software_build_id']}) serial={device['serial_number']} "
                f"udid={device['unique_device_id']}",
                flush=True,
            )
            print(f"activation-info: {len(body)} bytes", flush=True)
    except Exception as exc:  # noqa: BLE001 - any failure is a result here
        result["error"] = f"cannot prepare activation: {exc}"
        print(f"setup: FAIL - {result['error']}", flush=True)
        write_result(args.json, result)
        return 1

    host = subprocess.Popen(
        [sys.executable, "-I", str(Path(__file__).resolve()), "--serve"],
        stdout=subprocess.PIPE,
        text=True,
    )
    failures = 0
    try:
        if host.stdout is None or host.stdout.readline().strip() != "ready":
            raise RuntimeError("host process did not load the daemon frameworks")

        import frida

        try:
            session = frida.attach(host.pid)
            probe = session.create_script(PROBE_JS)
            probe.load()
            described = json.loads(probe.exports_sync.describe())
        except Exception as exc:  # noqa: BLE001 - injection failure is a result
            raise RuntimeError(f"cannot instrument the host process: {exc}") from exc

        def static() -> str:
            if described["module"] is None:
                raise RuntimeError("apsd's Mach-O is not loaded in the host process")
            return f"apsd loaded from {described['module']}"

        def sign() -> str:
            if args.agent is None:
                raise RuntimeError("no agent built, cannot sign")
            agent = session.create_script(args.agent.read_text())
            agent.load()
            signed = agent.exports_sync.sign(base64.b64encode(body).decode())
            signature = base64.b64decode(signed["signature"])
            chain = base64.b64decode(signed["certificate_chain"])
            result["signature"] = signed["signature"]
            result["certificate_chain"] = signed["certificate_chain"]

            print("-- apsd signature --", flush=True)
            print(f"bytes: {len(signature)}", flush=True)
            print(f"base64: {signed['signature']}", flush=True)
            print("-- apsd certificate chain --", flush=True)
            count = print_chain("chain", chain)

            if args.mode == "sign":
                return (
                    f"signature {len(signature)} bytes, "
                    f"chain {len(chain)} bytes ({count} certificates)"
                )

            status, text = albert_activate(body, signature, chain)
            result["albert_status"] = status
            result["albert_response"] = text
            print("-- albert --", flush=True)
            print(f"http: {status}, bytes: {len(text)}", flush=True)

            error = albert_error(text)
            if error is not None:
                raise RuntimeError(f"albert rejected the activation: {error}")
            return (
                f"signature {len(signature)} bytes, "
                f"chain {len(chain)} bytes ({count} certificates), albert {status}"
            )

        stage = "sign" if args.mode == "sign" else "activate"
        for name, step in (("static", static), (stage, sign)):
            error = run_stage(name, step)
            if error is not None:
                failures += 1
                result["error"] = result["error"] or error
    except Exception as exc:  # noqa: BLE001 - setup failure is a result here
        failures = 1
        result["error"] = result["error"] or str(exc)
        print(f"setup: FAIL - {exc}", flush=True)
    finally:
        host.terminate()

    write_result(args.json, result)
    verdict = "signed" if args.mode == "sign" else "activated"
    print(f"verdict: {verdict if failures == 0 else 'failed'}", flush=True)
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

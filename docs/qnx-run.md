# Build and run the QNX controller

This walkthrough builds the C controller with QNX SDP 8.0 on Ubuntu x86_64 and boots a QNX 8.0.0 x86_64 target in QEMU. The demo uses simulated scan and gate inputs. The optional macOS console uses Apple's Vision framework for the label photos and SQLite for inspection history.

## Build the target executable

Install QNX SDP 8.0 on a supported x86_64 host using your own QNX license. In the project checkout, run:

~~~sh
. "$HOME/qnx800/qnxsdp-env.sh"
make qnx-station
~~~

The make target runs qcc with the gcc_ntox86_64 variant and produces build/conveyor-controller-qnx. The source is station/controller.c.

## Create and boot a QEMU target

Create an Ed25519 key for the test VM on the machine that will connect to it:

~~~sh
ssh-keygen -t ed25519 -f "$HOME/.ssh/conveyor-demo"
~~~

If the SDK host is a separate machine, copy the public key to the SDK host and keep the private key on the connecting machine. On the SDK host, use an empty directory.

~~~sh
mkdir -p "$HOME/conveyor-qnx-image"
cd "$HOME/conveyor-qnx-image"
mkqnximage --type=qemu --arch=x86_64 --graphics=no \
  --hostname=conveyor-qnx --ssh-ident="$HOME/.ssh/conveyor-demo.pub" --build
~~~

The generated raw disk is output/disk-qemu. On the QEMU host, put this file in a working directory as disk-qemu and create a writable overlay. Run QEMU in that directory. The sample forwards SSH on loopback port 2222.

~~~sh
qemu-img create -f qcow2 -F raw -b "$PWD/disk-qemu" conveyor-demo.qcow2
qemu-system-x86_64 -accel tcg -cpu max -smp 2 -m 1024 \
  -display none -monitor none -serial file:qnx-serial.log \
  -drive file=conveyor-demo.qcow2,format=qcow2,if=ide \
  -netdev user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22 \
  -device virtio-net-pci,netdev=net0,mac=52:54:00:60:11:54 \
  -object rng-random,filename=/dev/urandom,id=rng0 \
  -device virtio-rng-pci,rng=rng0
~~~

If the SDK host differs from the QEMU host, copy the compiled executable back to the project checkout on the QEMU host before the next step. Use another unused local SSH port if 2222 is already occupied and use that port in the commands below.

## Execute the controller tests

From the project checkout on the QEMU host:

~~~sh
qnx_key="$HOME/.ssh/conveyor-demo"
ssh -p 2222 -i "$qnx_key" root@127.0.0.1 \
  'umask 077 && mkdir -p /data/conveyor-demo && uname -sr'
scp -P 2222 -i "$qnx_key" build/conveyor-controller-qnx \
  station/demo-controller.sh root@127.0.0.1:/data/conveyor-demo/
ssh -T -p 2222 -i "$qnx_key" root@127.0.0.1 \
  'cd /data/conveyor-demo && chmod 700 conveyor-controller-qnx && sh demo-controller.sh ./conveyor-controller-qnx'
~~~

The script checks that the executable reports runtime=qnx and prints a PASS for each parcel. The checks cover an on-time Sort B result, a late result that keeps the parcel in manual inspection, and one Sort A result despite two identical gate signals. [Recorded output](qnx-runtime.txt).

## Connect the Mac operator console

On the Mac that can reach the QNX SSH port, make a small SSH runner. With QEMU on a separate host, forward its loopback SSH port to the Mac and use the resulting local port. Use the key for the target VM created above.

~~~sh
cat > "$HOME/run-conveyor-qnx" <<'RUNNER'
#!/bin/sh
exec ssh -T -p 2222 -i "$HOME/.ssh/conveyor-demo" \
  -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=5 \
  root@127.0.0.1 /data/conveyor-demo/conveyor-controller-qnx
RUNNER
chmod 700 "$HOME/run-conveyor-qnx"
make station
CONVEYOR_CONTROLLER="$HOME/run-conveyor-qnx" node station/server.mjs
~~~

Open the console at http://127.0.0.1:4376. The status reads **QNX controller connected** (QNX 제어기 연결됨). Follow the [sample label walkthrough](../README.md#run-the-operator-console-on-macos) to reproduce the Sort B result and the saved hold.

[QNX virtual machine image generator](https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.utilities/topic/m/mkqnximage.html)

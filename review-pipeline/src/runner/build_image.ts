// build_image.ts <k3s-dir> <profile> <checkout> [ref], run as `rv build_image`. Builds the runner image of a profile on the k3s node
// (the node is amd64, this machine may not be, and k3s has no registry), then imports it into k3s. Run again when the checkout's
// dependencies change; the pods use the image, not the PR's lock file. Needs K3S_SSH like `rv k3s`. The build runs on the node in the
// background: follow it with the log path this prints.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mainAsync, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";
import { BATCH, must, pipe } from "../agent/remote.ts";

export async function main([here, profile, checkout, ref = "origin/develop"]: string[]): Promise<number> {
  if (!profile || !checkout) throw new Stop("usage: rv build_image <profile> <checkout> [ref]", 1);
  const node = process.env.K3S_SSH;
  if (!node) throw new Stop("set K3S_SSH (user@host of the k3s node)", 1);
  // The profile is a shell file (it defines rv_build), so the shell reads it.
  const conf = spawnSync("bash", ["-c", 'set -e; . "$1" >&2; printf "%s\\0%s" "$RV_IMAGE" "$(rv_build)"', "_", `${here}/profiles/${profile}.conf`], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (conf.status !== 0) throw new Stop(`ABORT: không đọc được ${here}/profiles/${profile}.conf`, 1);
  const [image, build] = conf.stdout.split("\0");
  const dockerfile = readFileSync(`${here}/profiles/${profile}.Dockerfile`);
  const dir = `/root/rv-build/${profile}`;
  must("ssh", [...BATCH, node, `rm -rf ${dir} && mkdir -p ${dir}`]);
  pipe(["git", "-C", checkout, "archive", "--format=tar", ref], ["ssh", ...BATCH, node, `tar -x -C ${dir}`]);
  must("ssh", [...BATCH, node, `cat > ${dir}/Dockerfile.review`], dockerfile);
  must("ssh", [...BATCH, node, `cd ${dir} && nohup sh -c '${build} && docker save ${image} | k3s ctr images import - && echo BUILD-OK' > ${dir}/build.log 2>&1 < /dev/null &`]);
  console.log(`đang build trên node, log: ${node}:${dir}/build.log (xong khi có dòng BUILD-OK)`);
  return 0;
}

if (isMain(import.meta)) await mainAsync(main);

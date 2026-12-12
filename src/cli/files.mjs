/**
 * `rn-devtools-hub push` and `pull`: files in and out of the app's sandbox.
 *
 * The same code as the push_file and pull_file tools, run directly: it is
 * host-side adb and simctl work, so no hub has to be running. Prints the
 * result as JSON and exits 1 when the copy failed or its md5 did not match.
 */

import { pullFile, pushFile } from "../../server/native.mjs";

export const parseFileArgs = (argv) => {
  const options = { source: null, dest: null, appId: undefined, target: undefined, md5: undefined, overwrite: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--app") options.appId = value();
    else if (flag === "--target") options.target = value();
    else if (flag === "--md5") options.md5 = value();
    else if (flag === "--overwrite") options.overwrite = true;
    else if (flag.startsWith("--")) throw new Error(`Unexpected argument: ${flag}`);
    else positional.push(flag);
  }
  if (positional.length !== 2) throw new Error("Pass a source and a destination");
  if (!options.appId) throw new Error("Pass --app <bundle id or package name>");
  [options.source, options.dest] = positional;
  return options;
};

export const runFileCommand = async (command, argv, io = {}) => {
  const options = parseFileArgs(argv);
  const write = io.write ?? ((line) => process.stdout.write(`${line}\n`));
  const copy = command === "push" ? (io.pushFile ?? pushFile) : (io.pullFile ?? pullFile);
  const result = await copy({ ...options, projectRoot: io.cwd ?? process.cwd() });
  write(JSON.stringify(result, null, 2));
  return result?.ok ? 0 : 1;
};

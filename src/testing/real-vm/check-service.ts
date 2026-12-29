/** check-service.ts <image name> <image ID> <other image ID> */
import { checkVmdContract } from "../vmd-contract.ts";

const [name, image, otherImage] = process.argv.slice(2);
if (name === undefined || image === undefined || otherImage === undefined)
  throw new Error(
    "usage: check-service.ts <image name> <image ID> <other image ID>",
  );

await checkVmdContract({
  socket: "/run/segno-vmd/vmd.sock",
  name,
  image,
  otherImage,
});
process.exit(0);

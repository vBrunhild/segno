/** check-service.ts <image ID> <other image ID> */
import { checkVmdContract } from "../vmd-contract.ts";

const [image, otherImage] = process.argv.slice(2);
if (image === undefined || otherImage === undefined)
  throw new Error("usage: check-service.ts <image ID> <other image ID>");

await checkVmdContract({
  socket: "/run/segno-vmd/vmd.sock",
  image,
  otherImage,
});
process.exit(0);

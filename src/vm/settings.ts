import { Config, Schema } from "effect";
import { ImageId } from "./vmd.ts";

const Images = Schema.Record(Schema.String, ImageId);

/** The server checks these settings at its start and passes them to the workers. */
export const VmSettings = Config.all({
  socket: Config.NonEmptyString("SEGNO_VMD_SOCKET").pipe(
    Config.withDefault("/run/segno-vmd/vmd.sock"),
  ),

  /** The names that workflows use for the imported images. */
  images: Config.schema(Schema.fromJsonString(Images), "SEGNO_VM_IMAGES").pipe(
    Config.withDefault<typeof Images.Type>({}),
  ),
});
export type VmSettings = Config.Success<typeof VmSettings>;

export const vmEnvironment = ({ socket, images }: VmSettings) => ({
  SEGNO_VMD_SOCKET: socket,
  SEGNO_VM_IMAGES: JSON.stringify(images),
});

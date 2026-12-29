import { Config } from "effect";

/** The server checks these settings at its start and passes them to the workers. */
export const VmSettings = Config.all({
  socket: Config.NonEmptyString("SEGNO_VMD_SOCKET").pipe(
    Config.withDefault("/run/segno-vmd/vmd.sock"),
  ),
});
export type VmSettings = Config.Success<typeof VmSettings>;

export const vmEnvironment = ({ socket }: VmSettings) => ({
  SEGNO_VMD_SOCKET: socket,
});

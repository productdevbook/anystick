export type ControllerErrorName =
  | "BusyError"
  | "DriverError"
  | "PermissionError"
  | "NoAnswerError"
  | "DisconnectedError"
  | "CancelledError"
  | "UseJoystickError"

export class ControllerError extends Error {
  declare name: ControllerErrorName

  constructor(name: ControllerErrorName, message: string, cause?: unknown) {
    super(message, { cause })
    this.name = name
  }
}

export const noAnswer = () => new ControllerError("NoAnswerError", "No valid stick response")
export const disconnected = () => new ControllerError("DisconnectedError", "The controller disconnected")

export function failure(error: unknown, stage: "picker" | "open" | "claim" | "transfer") {
  if (error instanceof ControllerError) return error
  const name = (error as Error)?.name
  if (stage === "picker" && (name === "NotFoundError" || name === "AbortError"))
    return new ControllerError("CancelledError", "No controller selected", error)
  if (name === "NotAllowedError" || name === "SecurityError" || stage === "picker")
    return new ControllerError("PermissionError", "Check site and system permissions", error)
  if (name === "NotFoundError" || name === "DisconnectedError" || (stage === "transfer" && name === "NetworkError"))
    return new ControllerError("DisconnectedError", "The controller disconnected", error)
  if (name === "InvalidStateError" || name === "BusyError" || (stage === "claim" && name === "NetworkError"))
    return new ControllerError("BusyError", "Close other tabs and controller apps, then check the driver", error)
  if (stage === "transfer") return new ControllerError("NoAnswerError", "Controller transfer failed", error)
  return new ControllerError("DriverError", "Check the interface driver and close other controller apps", error)
}

export async function pick<T>(choose: () => Promise<T>) {
  try {
    return await choose()
  } catch (error) {
    throw failure(error, "picker")
  }
}

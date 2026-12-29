/**
 * Draws the app's shared notice and confirmation dialogs. Code anywhere in the app asks for a dialog through
 * the app dialog store, and this component shows the current one and reports the user's answer back.
 */
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useAppDialogStore } from "@/stores/app-dialog-store"

/** Shows the dialog waiting in the store, if any; closing it counts as a "no" answer. */
export function AppDialogHost() {
  const { t } = useTranslation()
  const current = useAppDialogStore((state) => state.current)
  const settle = useAppDialogStore((state) => state.settle)

  if (!current) return null

  const destructive = current.variant === "destructive"
  return (
    <Dialog
      key={current.id}
      open
      onOpenChange={(open) => {
        if (!open) settle(current.id, false)
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {current.title ?? t(current.kind === "confirm" ? "common.confirm" : "common.notice")}
          </DialogTitle>
          <DialogDescription className="whitespace-pre-wrap break-words">
            {current.message}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          {current.kind === "confirm" && (
            <Button variant="outline" onClick={() => settle(current.id, false)}>
              {current.cancelLabel ?? t("common.cancel")}
            </Button>
          )}
          <Button
            variant={destructive ? "destructive" : "default"}
            onClick={() => settle(current.id, true)}
            autoFocus
          >
            {current.confirmLabel ?? t("common.ok")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

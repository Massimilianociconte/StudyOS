import { useShallow } from "zustand/react/shallow";
import { useStudyStore } from "../store/useStudyStore";
import { focusClockSession } from "../lib/focusClockSession";
import { FocusClock, useFocusClockTime } from "./FocusClock";

interface ActiveFocusClockProps {
  autoEnabled: boolean;
  onAutoChange: (enabled: boolean) => void;
  onClose: () => void;
}

export function ActiveFocusClock(props: ActiveFocusClockProps) {
  const { timer, subjects } = useStudyStore(useShallow((state) => ({ timer: state.timer, subjects: state.subjects })));
  const now = useFocusClockTime(true);
  return <FocusClock {...props} open now={now} session={focusClockSession(timer, subjects, now.getTime())} />;
}

import type { OptimizationScenario, ShiftSchedule } from "@endfield/domain";
import { DEFAULT_SHIFT_SCHEDULE, formatShiftTime, getShiftDurationMinutes } from "@endfield/data";

interface Props {
  scenario: OptimizationScenario;
  rooms: Array<{ id: string; label: string }>;
  onChange: (roomId: string, schedule: ShiftSchedule) => void;
  onModeChange: (mode: "optimized" | "fixed") => void;
}

export function ShiftRotationControls({ scenario, rooms, onChange, onModeChange }: Props) {
  const automatic = scenario.options.shiftRotation?.scheduleMode !== "fixed";
  return <article className="roomCard shiftRotationCard" aria-label="Cabin shift schedules">
    <h3>Shift schedules</h3>
    <label className="plannerCell">
      <span>Schedule mode</span>
      <select aria-label="Shift schedule mode" value={automatic ? "optimized" : "fixed"}
        onChange={(event) => onModeChange(event.target.value as "optimized" | "fixed")}>
        <option value="optimized">Optimize shift times and teams</option>
        <option value="fixed">Use my fixed shift times</option>
      </select>
    </label>
    <p>{automatic ? "The planner will suggest teams and hours." : "Set Shift A. Shift B covers the remaining hours."}</p>
    <details className="moreDetails">
      <summary>How shifts work</summary>
      <div className="detailsBody">
        <p>A room rotates when both shifts have a team. With one team, it runs normally and rests as needed.</p>
        <p>Shifts use whole hours, can run overnight, and account for Mood and rest. The planner checks the daily rotation and estimates a plan for automatic schedules.</p>
      </div>
    </details>
    {!automatic && <>
    <div className="shiftScheduleList">
      {rooms.map((room) => {
        const schedule = scenario.options.shiftRotation?.schedules?.[room.id] ?? DEFAULT_SHIFT_SCHEDULE;
        const duration = getShiftDurationMinutes(schedule);
        const points = [...new Set([0, schedule.startMinute, schedule.endMinute, 1440])].sort((a, b) => a - b);
        return <div className="shiftScheduleRow" key={room.id} id={`validation-target-shift-${room.id}`} tabIndex={-1}>
          <strong>{room.label}</strong>
          <div className="shiftScheduleFields">
            {(["startMinute", "endMinute"] as const).map((field) => <label key={field}>
              <span>A {field === "startMinute" ? "starts" : "ends"}</span>
              <select aria-label={`${room.label} Shift A ${field === "startMinute" ? "start" : "end"}`}
                value={formatShiftTime(schedule[field])}
                onChange={(event) => {
                  if (!event.target.value) return;
                  const [hours, minutes] = event.target.value.split(":").map(Number);
                  onChange(room.id, { ...schedule, [field]: hours! * 60 + minutes! });
                }}>
                {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={formatShiftTime(hour * 60)}>{formatShiftTime(hour * 60)}</option>)}
              </select>
            </label>)}
            <button type="button" className="secondary" aria-label={`Swap ${room.label} shift hours`}
              onClick={() => onChange(room.id, { startMinute: schedule.endMinute, endMinute: schedule.startMinute })}>Swap hours</button>
            <button type="button" className="secondary" aria-label={`Reset ${room.label} shift hours`}
              onClick={() => onChange(room.id, { ...DEFAULT_SHIFT_SCHEDULE })}>Reset</button>
          </div>
          {duration === 0 ? <p className="warningText">Choose different start and end times.</p> : <>
            <div className="shiftTimeline" aria-label={`${room.label}: Shift A ${(duration / 60).toFixed(1)} hours, Shift B ${((1440 - duration) / 60).toFixed(1)} hours`}>
              {points.slice(0, -1).map((start, index) => {
                const active = (start - schedule.startMinute + 1440) % 1440 < duration;
                return <span key={start} className={active ? "shiftTimelineA" : "shiftTimelineB"}
                  style={{ flexGrow: points[index + 1]! - start }}>{active ? "A" : "B"}</span>;
              })}
            </div>
            <small>A {formatShiftTime(schedule.startMinute)}–{formatShiftTime(schedule.endMinute)} ({(duration / 60).toFixed(1)}h) · B {formatShiftTime(schedule.endMinute)}–{formatShiftTime(schedule.startMinute)} ({((1440 - duration) / 60).toFixed(1)}h)</small>
          </>}
        </div>;
      })}
    </div>
    </>}
  </article>;
}

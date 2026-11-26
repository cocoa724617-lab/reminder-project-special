import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../contexts/useAuth.js";
import { useTask, useLabelNames } from "../hooks/useTasks.js";
import { useFcmToken } from "../hooks/useFcmToken.js";
import { saveTask, deleteTask } from "../services/taskService.js";
import {
  TASK_LABELS,
  getTaskLabel,
  normalizeImportance,
  normalizeUrgency,
  formatTimeLeftJa,
} from "../utils/taskLabels.js";
import CalendarDatePicker from "../components/CalendarDatePicker.jsx";
import TimeSelect from "../components/TimeSelect.jsx";

// 「必ず通知する時間」は締切の「◯時間◯分前」で設定し、{ unit: "minutes", value: 合計の分 } で保存する。
// 設定できるのは24時間前まで（Cloud Functions側 MAX_FIXED_REMINDER_MINUTES と同じ値）。
const MAX_FIXED_REMINDER_MINUTES = 24 * 60;

// 保存済みの設定をフォーム用に整える。以前のボタン選択式で保存された {unit: "hours"} は分に直し、
// 24時間を超えるもの（「1日前」「1週間前」など）や、古い絶対日時形式 {date, time} は捨てる。
// 重複を除いて、締切から遠い順（分が大きい順）に並べる。
function sanitizeFixedReminders(value) {
  if (!Array.isArray(value)) return [];
  const minutesList = value
    .map((r) => {
      const v = Number(r && r.value);
      if (r?.unit === "hours") return v * 60;
      if (r?.unit === "minutes") return v;
      return NaN;
    })
    .filter((m) => Number.isInteger(m) && m > 0 && m <= MAX_FIXED_REMINDER_MINUTES);
  return [...new Set(minutesList)].sort((a, b) => b - a).map((m) => ({ unit: "minutes", value: m }));
}

function toDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const emptyFormState = {
  name: "",
  color: "none",
  priority: "medium",
  urgency: "today",
  description: "",
  dueDate: "",
  dueTimeEnabled: false,
  dueTime: "18:00",
  repeatEnabled: false,
  repeatFrequency: "weekly",
  notifyEnabled: true,
  fixedReminders: [],
};

// 既存 task-form.html の populateForm と同じフォールバック仕様で、編集対象タスクをフォームの初期値へ変換する。
function buildFormFromTask(existingTask) {
  return {
    name: existingTask.name || existingTask.title || "",
    color: existingTask.color || "none",
    priority: normalizeImportance(existingTask.priority || existingTask.importance || existingTask.priorityLevel || "medium"),
    urgency: normalizeUrgency(existingTask.urgency),
    description: existingTask.description || existingTask.memo || "",
    dueDate: existingTask.dueDate || existingTask.date || "",
    dueTimeEnabled: !!existingTask.dueTime,
    dueTime: existingTask.dueTime || "18:00",
    repeatEnabled: !!existingTask.repeat && existingTask.repeat !== "none",
    repeatFrequency: existingTask.repeat && existingTask.repeat !== "none" ? existingTask.repeat : "weekly",
    notifyEnabled: existingTask.enabled !== false,
    fixedReminders: sanitizeFixedReminders(existingTask.fixedReminders),
  };
}

function TaskFormPage() {
  const [searchParams] = useSearchParams();
  const editId = searchParams.get("id");
  const navigate = useNavigate();
  const { currentUser } = useAuth();
  const { task: existingTask, isLoading, error } = useTask(editId);
  const labelNames = useLabelNames();
  // 通知トークンをFirestoreへ同期する副作用だけが目的（許可済みなら静かに再取得・保存する）。
  // 通知の送信自体はCloud Functions側がusers/{uid}.fcmTokenを読みに行うので、戻り値はここでは使わない。
  useFcmToken();

  const [form, setForm] = useState(emptyFormState);
  const [isSaving, setIsSaving] = useState(false);
  // 直近でフォームに反映した既存タスクのidを覚えておき、非同期取得が終わって
  // existingTask が変化した瞬間だけ1回フォームへ反映する（レンダー中に条件付きでsetStateする公式パターン）。
  const [hydratedTaskId, setHydratedTaskId] = useState(null);
  // 固定通知時刻は普段は畳んでおく。
  // 既存タスクに固定通知時刻が設定済みの場合だけ、編集時に見失わないよう開いた状態にする。
  const [isNotifyDetailsOpen, setIsNotifyDetailsOpen] = useState(false);
  // 「必ず通知する時間」の入力中の値（［追加］で fixedReminders に入る）。
  const [reminderHours, setReminderHours] = useState(1);
  const [reminderMinutes, setReminderMinutes] = useState(0);

  if (existingTask && existingTask.id !== hydratedTaskId) {
    setHydratedTaskId(existingTask.id);
    setForm(buildFormFromTask(existingTask));
    setIsNotifyDetailsOpen(sanitizeFixedReminders(existingTask.fixedReminders).length > 0);
  }

  if (editId && isLoading) {
    return (
      <section className="page-placeholder">
        <p>読み込み中</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="page-placeholder">
        <p className="error-message">タスクの取得に失敗しました。時間をおいて再度お試しください。</p>
      </section>
    );
  }

  function updateField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function shiftDueDate(days) {
    const base = form.dueDate ? new Date(`${form.dueDate}T00:00:00`) : new Date();
    base.setDate(base.getDate() + days);
    updateField("dueDate", toDateStr(base));
  }

  // オフセットは締切を基準に計算するため、期限の日付が無いと選べない。
  // 時刻が無い（日付だけの）場合は、その日の24:00を締切として計算する（Cloud Functions側 computeCycleDeadline）。
  const canUseFixedReminders = !!form.dueDate;

  const pendingReminderMinutes = reminderHours * 60 + reminderMinutes;
  const canAddFixedReminder =
    pendingReminderMinutes > 0 &&
    pendingReminderMinutes <= MAX_FIXED_REMINDER_MINUTES &&
    !form.fixedReminders.some((r) => r.value === pendingReminderMinutes);

  function addFixedReminder() {
    if (!canAddFixedReminder) return;
    setForm((prev) => ({
      ...prev,
      fixedReminders: sanitizeFixedReminders([...prev.fixedReminders, { unit: "minutes", value: pendingReminderMinutes }]),
    }));
  }

  function removeFixedReminder(minutes) {
    setForm((prev) => ({ ...prev, fixedReminders: prev.fixedReminders.filter((r) => r.value !== minutes) }));
  }

  async function handleSave() {
    if (!form.name.trim()) {
      alert("以下の項目を確認してください：\n\n・タスク名を入力してください");
      return;
    }

    const taskObj = {
      ...(existingTask || {}),
      id: editId || null,
      name: form.name,
      title: form.name,
      description: form.description,
      memo: form.description,
      enabled: form.notifyEnabled,
      status: (existingTask && existingTask.status) || "未完了",
      priority: form.priority,
      urgency: form.urgency,
      color: form.color,
      dueDate: form.dueDate || null,
      dueTime: form.dueTimeEnabled ? form.dueTime : null,
      repeat: form.repeatEnabled ? form.repeatFrequency : "none",
      // 実際のリマインダー予約（reminders コレクション）はCloud Functions側(onTaskWritten)が
      // このdueDate/dueTimeとfixedRemindersから計算して作り直す。繰り返しタスクが次の期限へ
      // 進んだ時も、タスク更新のたびに呼ばれる同じ仕組みで自動的に再スケジュールされる。
      fixedReminders: canUseFixedReminders ? form.fixedReminders : [],
    };

    setIsSaving(true);
    try {
      await saveTask(currentUser.uid, taskObj);
      alert("保存しました");
      navigate("/tasks");
    } catch (err) {
      console.error("タスクの保存に失敗しました:", err);
      alert("保存に失敗しました。時間をおいて再度お試しください。");
    } finally {
      setIsSaving(false);
    }
  }

  async function handleDelete() {
    if (!window.confirm("このタスクを削除しますか？この操作は取り消せません。")) return;
    try {
      await deleteTask(currentUser.uid, editId);
      navigate("/tasks");
    } catch (err) {
      console.error("タスクの削除に失敗しました:", err);
      alert("削除に失敗しました。時間をおいて再度お試しください。");
    }
  }

  function handleCancel() {
    navigate("/tasks");
  }

  return (
    <section id="task-form-screen">
      <div className="card">
        <div className="modal-field">
          <input
            className="modal-name-input"
            type="text"
            placeholder="タスク名を入力"
            value={form.name}
            onChange={(event) => updateField("name", event.target.value)}
            required
          />
        </div>

        <div className="modal-field">
          <span className="modal-field-label">色ラベル</span>
          <div className="color-picker">
            {Object.entries(TASK_LABELS).map(([key, meta]) => (
              <button
                key={key}
                type="button"
                className={`color-swatch${form.color === key ? " is-selected" : ""}`}
                style={{ "--swatch-color": meta.color }}
                aria-label={labelNames[key] || meta.name}
                onClick={() => updateField("color", key)}
              >
                <span className="color-check">✓</span>
              </button>
            ))}
          </div>
          <p className="color-label-text">{getTaskLabel(form.color, labelNames).name}</p>
        </div>

        <div className="modal-field">
          <span className="modal-field-label">重要度</span>
          <select value={form.priority} onChange={(event) => updateField("priority", event.target.value)}>
            <option value="low">低</option>
            <option value="medium">中</option>
            <option value="high">高</option>
          </select>
        </div>

        <div className="modal-field">
          <span className="modal-field-label">優先度</span>
          <select value={form.urgency} onChange={(event) => updateField("urgency", event.target.value)}>
            <option value="today">今日やる</option>
            <option value="thisWeek">今週中</option>
            <option value="whenFree">余裕があれば</option>
          </select>
        </div>

        <div className="modal-field">
          <span className="modal-field-label">メモ</span>
          <textarea
            rows={3}
            placeholder="補足があれば自由に書けます"
            value={form.description}
            onChange={(event) => updateField("description", event.target.value)}
          />
        </div>

        <div className="modal-field form-section-divider">
          <span className="modal-field-label">期限</span>
          <div className="due-date-row">
            <button type="button" className="due-side-button" aria-label="前日" onClick={() => shiftDueDate(-1)}>
              ‹
            </button>
            <span className="due-date-value">{form.dueDate || "未設定"}</span>
            <button type="button" className="due-side-button" aria-label="翌日" onClick={() => shiftDueDate(1)}>
              ›
            </button>
          </div>
          <CalendarDatePicker value={form.dueDate} onChange={(dateStr) => updateField("dueDate", dateStr)} />

          <div className="modal-field-row due-time-toggle-row">
            <span className="modal-field-label">時刻を指定する</span>
            <label className="ios-toggle">
              <input
                type="checkbox"
                checked={form.dueTimeEnabled}
                onChange={(event) => updateField("dueTimeEnabled", event.target.checked)}
              />
              <span className="ios-toggle-track">
                <span className="ios-toggle-thumb"></span>
              </span>
            </label>
          </div>
          {form.dueTimeEnabled && (
            <TimeSelect value={form.dueTime} onChange={(timeStr) => updateField("dueTime", timeStr)} />
          )}
        </div>

        <div className="modal-field modal-field-row">
          <span className="modal-field-label">繰り返す</span>
          <label className="ios-toggle">
            <input
              type="checkbox"
              checked={form.repeatEnabled}
              onChange={(event) => updateField("repeatEnabled", event.target.checked)}
            />
            <span className="ios-toggle-track">
              <span className="ios-toggle-thumb"></span>
            </span>
          </label>
        </div>

        {form.repeatEnabled && (
          <div className="modal-field">
            <span className="modal-field-label">繰り返す頻度</span>
            <select value={form.repeatFrequency} onChange={(event) => updateField("repeatFrequency", event.target.value)}>
              <option value="daily">毎日</option>
              <option value="weekly">毎週</option>
              <option value="monthly">毎月</option>
              <option value="yearly">毎年</option>
            </select>
          </div>
        )}

        <div className="modal-field modal-field-row form-section-divider">
          <span className="modal-field-label">通知する</span>
          <label className="ios-toggle">
            <input
              type="checkbox"
              checked={form.notifyEnabled}
              onChange={(event) => updateField("notifyEnabled", event.target.checked)}
            />
            <span className="ios-toggle-track">
              <span className="ios-toggle-thumb"></span>
            </span>
          </label>
        </div>

        {form.notifyEnabled && (
          <div className="modal-field">
            <button
              type="button"
              className={`field-disclosure-toggle${isNotifyDetailsOpen ? " is-expanded" : ""}`}
              aria-expanded={isNotifyDetailsOpen}
              onClick={() => setIsNotifyDetailsOpen((prev) => !prev)}
            >
              <span>
                通知の詳細設定
                <span className="field-disclosure-summary">
                  （{form.fixedReminders.length > 0 ? `${form.fixedReminders.length}件` : "未設定"}）
                </span>
              </span>
              <span className="field-disclosure-icon" aria-hidden="true">
                ▾
              </span>
            </button>

            <div className={`field-disclosure-panel${isNotifyDetailsOpen ? " is-expanded" : ""}`}>
              <div className="field-disclosure-panel-inner">
                <div className="modal-field">
                  <span className="modal-field-label">必ず通知する時間</span>
                  {!canUseFixedReminders ? (
                    <p className="fixed-reminder-disabled-note">期限の日付を設定すると選べるようになります。</p>
                  ) : (
                    <div className="fixed-reminder-editor">
                      {!form.dueTimeEnabled && (
                        <p className="fixed-reminder-hint">時刻を指定していないので、その日の24:00を締切として計算します。</p>
                      )}
                      <div className="fixed-reminder-input-row">
                        <span className="fixed-reminder-unit">締切の</span>
                        <div className="time-select">
                          <select
                            id="fixed-reminder-hours"
                            aria-label="何時間前"
                            value={reminderHours}
                            onChange={(event) => setReminderHours(Number(event.target.value))}
                          >
                            {Array.from({ length: 25 }, (_, h) => (
                              <option key={h} value={h}>
                                {h}
                              </option>
                            ))}
                          </select>
                        </div>
                        <span className="fixed-reminder-unit">時間</span>
                        <div className="time-select">
                          <select
                            id="fixed-reminder-minutes"
                            aria-label="何分前"
                            value={reminderMinutes}
                            onChange={(event) => setReminderMinutes(Number(event.target.value))}
                          >
                            {Array.from({ length: 60 }, (_, m) => (
                              <option key={m} value={m}>
                                {String(m).padStart(2, "0")}
                              </option>
                            ))}
                          </select>
                        </div>
                        <span className="fixed-reminder-unit">分前</span>
                      </div>
                      {pendingReminderMinutes > MAX_FIXED_REMINDER_MINUTES && (
                        <p className="fixed-reminder-hint">設定できるのは24時間前までです。</p>
                      )}
                      <button
                        type="button"
                        className="add-fixed-reminder-button"
                        onClick={addFixedReminder}
                        disabled={!canAddFixedReminder}
                      >
                        ＋ この時間を追加
                      </button>
                      {form.fixedReminders.length > 0 && (
                        <div className="fixed-reminder-option-row">
                          {form.fixedReminders.map((r) => (
                            <button
                              key={r.value}
                              type="button"
                              className="fixed-reminder-option is-selected"
                              aria-label={`${formatTimeLeftJa(r.value)}前を削除`}
                              onClick={() => removeFixedReminder(r.value)}
                            >
                              {formatTimeLeftJa(r.value)}前 ×
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        <button type="button" onClick={handleSave} disabled={isSaving}>
          {isSaving ? "保存中…" : "保存する"}
        </button>
        <button type="button" className="btn-secondary" onClick={handleCancel}>
          キャンセル
        </button>
        {editId && (
          <button type="button" className="delete-task-button" onClick={handleDelete}>
            設定を削除
          </button>
        )}
      </div>
    </section>
  );
}

export default TaskFormPage;

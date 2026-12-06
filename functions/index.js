const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();

// 「うっかり防止リマインダー」：1日1回、この中からランダムに1つ選んで送る。
// 特定のタスクに紐付かないため、reminders コレクションでは kind: "daily" として扱う。
const DAILY_REMINDER_MESSAGES = [
 "今日もログインだけしようよ！",
 "ちょっと顔見せるだけでもいいから、覗いてみない？",
 "開くだけでも今日はえらい、えらい！",
 "連続記録、ここで止めちゃうのもったいないよ？",
 "今日のあなた、まだ記録されてないよ〜"
];

function pickRandomDailyReminderMessage() {
  return DAILY_REMINDER_MESSAGES[Math.floor(Math.random() * DAILY_REMINDER_MESSAGES.length)];
}

function timeStringToMinutes(timeStr) {
  const [h, m] = String(timeStr || "").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

// start < end の通常区間、start > end の日またぎ区間の両方に対応した範囲判定
function isInRange(minutes, start, end) {
  if (start === end) return false;
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end;
}

function isExcluded(minutes, excludeTimes) {
  return (excludeTimes || []).some((range) => {
    if (!range.start || !range.end) return false;
    return isInRange(minutes, timeStringToMinutes(range.start), timeStringToMinutes(range.end));
  });
}

function isMinuteAllowed(minuteOfDay, startMinutes, endMinutes, excludeTimes) {
  return isInRange(minuteOfDay, startMinutes, endMinutes) && !isExcluded(minuteOfDay, excludeTimes);
}

// 「必ず通知する時間」(期限からの相対オフセット)が除外時間帯(「通知を辞めてほしい時間」)に
// かぶっていたら、その除外時間帯が終わる時刻までずらす。①の「ランダムに実行していい時間帯」は
// うっかり防止リマインダー(computeDailyReminderTime)専用のスコープなので、ここでは意図的に見ない。
// 除外時間帯が連続/重複していても、もう除外時間でなくなるまで繰り返しずらす(念のため上限20回)。
function shiftPastExcludeTimes(date, excludeTimes) {
  if (!Array.isArray(excludeTimes) || excludeTimes.length === 0) return date;

  let current = date;
  for (let i = 0; i < 20; i++) {
    const { y, m, d } = getJstDateParts(current);
    const dayStart = jstCalendarMinuteToUtcDate(y, m, d, 0);
    const minuteOfDay = Math.round((current.getTime() - dayStart.getTime()) / 60000);

    const hit = excludeTimes.find((range) => {
      if (!range.start || !range.end) return false;
      return isInRange(minuteOfDay, timeStringToMinutes(range.start), timeStringToMinutes(range.end));
    });
    if (!hit) return current;

    const startMinutes = timeStringToMinutes(hit.start);
    const endMinutes = timeStringToMinutes(hit.end);
    // 日またぎ(start > end)の除外時間帯で、かつ今いるのが夜側(start以降)の場合だけ、
    // 終了時刻は「翌日」の分になる(朝側=end未満にいる場合は終了時刻はその日のうち)。
    const dayOffset = startMinutes > endMinutes && minuteOfDay >= startMinutes ? 1 : 0;
    const endDayUtcMs = Date.UTC(y, m - 1, d) + dayOffset * 86400000;
    const endDayDate = new Date(endDayUtcMs);
    const { y: ey, m: em, d: ed } = getJstDateParts(endDayDate);
    current = jstCalendarMinuteToUtcDate(ey, em, ed, endMinutes);
  }
  return current;
}

// JSTは常にUTC+9(サマータイムなし)なので、暦日+分オフセットから直接UTCのDateを作れる
function jstCalendarMinuteToUtcDate(y, m, d, minuteOfDay) {
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - 9 * 60 * 60000 + minuteOfDay * 60000);
}

function getJstDateParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  return {
    y: Number(parts.find((p) => p.type === "year").value),
    m: Number(parts.find((p) => p.type === "month").value),
    d: Number(parts.find((p) => p.type === "day").value)
  };
}

// 指定した暦日(JST)の許可時間帯に入る1分刻みの候補時刻を列挙する
function buildAllowedInstantsForJstDate(y, m, d, startMinutes, endMinutes, excludeTimes, afterDate) {
  const instants = [];
  for (let minute = 0; minute < 1440; minute++) {
    if (!isMinuteAllowed(minute, startMinutes, endMinutes, excludeTimes)) continue;
    const instant = jstCalendarMinuteToUtcDate(y, m, d, minute);
    if (afterDate && instant <= afterDate) continue;
    instants.push(instant);
  }
  return instants;
}

// 「必ず通知する時間」(kind: "fixed")は締切の何分前かで持つ。設定できるのは24時間前まで。
// クライアント側 TaskFormPage.jsx の MAX_FIXED_REMINDER_MINUTES と同じ値。
const MAX_FIXED_REMINDER_MINUTES = 24 * 60;

// fixedRemindersの1件を「締切の何分前か」に直す。新形式は {unit: "minutes"}。
// {unit: "hours"} は「◯時間◯分前」入力に変える前の設定で、タスクを保存し直すまで残っているため分に直して使う。
// 24時間を超えるもの（以前の「1日前」「1週間前」など）は使わない。
function toFixedReminderMinutes(offset) {
  const value = Number(offset && offset.value);
  if (!Number.isFinite(value) || value <= 0) return null;
  const minutes = offset.unit === "hours" ? value * 60 : offset.unit === "minutes" ? value : null;
  return minutes && minutes <= MAX_FIXED_REMINDER_MINUTES ? minutes : null;
}

// 期限の時刻が無い（日付だけの）タスクも対象。その場合の締切はその日の24:00（computeCycleDeadline）。
function shouldScheduleFixedReminders(task) {
  return (
    !!task &&
    task.status !== "完了" &&
    task.enabled !== false &&
    Array.isArray(task.fixedReminders) &&
    task.fixedReminders.length > 0 &&
    !!task.dueDate
  );
}

// 通知本文に差し込む「期限：〜」表示用テキストを作る。dueDate（既存タスクではdate）を
// 持たないタスク（頻度指定のみのタスクなど、特定の期限を持たないもの）はnullを返す。
// クライアント側 getReminderLabel の「期限：」表示と同じ dueDate||date のフォールバックに揃えている。
function formatDeadlineJa(dueDateStr, dueTimeStr) {
  const dateMatch = String(dueDateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) return null;
  const [, y, m, d] = dateMatch;
  const datePart = `${y}年${Number(m)}月${Number(d)}日`;

  const timeMatch = String(dueTimeStr || "").match(/^(\d{1,2}):(\d{1,2})$/);
  if (!timeMatch) return datePart;
  return `${datePart} ${timeMatch[1].padStart(2, "0")}:${timeMatch[2].padStart(2, "0")}`;
}

// 上と同じ入力から、通知の timestamp（対応ブラウザ/OSではタイトル横の時刻表示に使われる）用のDateを作る。
// 時刻未設定のタスクは0:00とみなす（日付だけでも「その日が期限」であることは示せるため）。
function computeDeadlineDate(dueDateStr, dueTimeStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dueDateStr || ""))) return null;
  const timePart = /^\d{1,2}:\d{1,2}$/.test(String(dueTimeStr || "")) ? dueTimeStr : "00:00";
  const date = new Date(`${dueDateStr}T${timePart}:00+09:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

// 繰り返しタスクの「今回分の締切」。期限時刻があればその時刻、日付だけならその日の終わり(翌日0:00)とする
// （computeDeadlineDateは日付だけだと0:00を返すため、そのまま使うと期限当日の朝に次回へ進んでしまう）。
// クライアント側 taskLabels.js の getCycleDeadline と同じ仕様。変更する場合は両方揃えること。
function computeCycleDeadline(task) {
  const deadline = computeDeadlineDate(task?.dueDate, task?.dueTime);
  if (!deadline) return null;
  const hasTime = /^\d{1,2}:\d{1,2}$/.test(String(task?.dueTime || ""));
  return hasTime ? deadline : new Date(deadline.getTime() + 24 * 60 * 60 * 1000);
}

// 締切までの残り分数を「2日5時間12分」「2時間30分」「45分」の形にする（0の単位は省く）。
// クライアント側 taskLabels.js の formatTimeLeftJa と同じ表記。変更する場合は両方揃えること。
function formatTimeLeftJa(minutesLeft) {
  const days = Math.floor(minutesLeft / 1440);
  const hours = Math.floor((minutesLeft % 1440) / 60);
  const minutes = minutesLeft % 60;
  return [days && `${days}日`, hours && `${hours}時間`, minutes && `${minutes}分`].filter(Boolean).join("");
}

// 通知・画面のカウントダウンに添える声かけ。残りが少ない段階ほど優先される。
// クライアント側 taskLabels.js の COUNTDOWN_HINTS と同じ内容。変更する場合は両方揃えること。
const COUNTDOWN_HINTS = [
  { withinMinutes: 2 * 60, text: "もうやらないと！" },
  { withinMinutes: 2 * 24 * 60, text: "全体量だけ確認しよう！" },
];

function pickCountdownHint(minutesLeft) {
  const hint = COUNTDOWN_HINTS.find((h) => minutesLeft <= h.withinMinutes);
  return hint ? hint.text : null;
}

// react-app/src/utils/taskLabels.js の TASK_LABELS と同じ既定名（色自体は通知本文では使わないため持たない）。
// 変更する場合はクライアント側とずれないよう両方直すこと。
const TASK_LABEL_DEFAULT_NAMES = {
  none: "ラベルなし",
  urgent: "緊急",
  school: "学校",
  life: "生活",
  jobhunt: "就活",
  "think-later": "後で考える"
};

// クライアント側 getTaskLabel と同じ仕様：ユーザーがカスタマイズした名前（users/{uid}.labelNames）が
// あれば優先し、無ければ既定名。未知の色キーは"none"扱いにする。
function resolveLabelName(color, labelNames) {
  const key = color && TASK_LABEL_DEFAULT_NAMES[color] ? color : "none";
  return (labelNames && labelNames[key]) || TASK_LABEL_DEFAULT_NAMES[key];
}

// react-app/src/components/PostponeTimeSelector.jsx の選択肢と、通知の「1時間後」クイックアクションの
// 固定ラベルをまとめて受け取り、実際の再通知時刻(Date)を計算する。
// 「今日の夜」「明日の朝」はgetJstDateParts経由でJSTの日付を取り、+09:00を明示して組み立てる
// （computeDeadlineDateと同じやり方。サーバーの実行タイムゾーン(UTC)に依存しないようにするため）。
function computePostponeRemindAt(laterTime, now) {
  const addMs = (ms) => new Date(now.getTime() + ms);

  if (laterTime === "10分後") return addMs(10 * 60 * 1000);
  if (laterTime === "30分後") return addMs(30 * 60 * 1000);
  if (laterTime === "1時間後" || laterTime === "通知から1時間後") return addMs(60 * 60 * 1000);

  if (laterTime === "今日の夜") {
    const { y, m, d } = getJstDateParts(now);
    const target = new Date(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T20:00:00+09:00`);
    // 既に20時を過ぎている場合は、その場で過去向けの通知を予約してしまわないよう24時間後に倒す。
    return target.getTime() > now.getTime() ? target : addMs(24 * 60 * 60 * 1000);
  }

  if (laterTime === "明日の朝") {
    const { y, m, d } = getJstDateParts(addMs(24 * 60 * 60 * 1000));
    return new Date(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T09:00:00+09:00`);
  }

  // 未知のラベルが来た場合は安全側(1時間後)にフォールバックする。
  return addMs(60 * 60 * 1000);
}

// 「あとでやる」で選んだ時間に、実際にもう一度通知するための予約を1件作る。
// 既存のkind(fixed/daily)とは別のkind:"postponed"として扱い、本文はsendReminderNotifications側で
// 「締め切りが近づいています」ではなく、ハードルを下げる軽い文言にする。
async function createPostponeReminder(uid, taskId, task, userData, laterTime, now) {
  if (!userData || !userData.fcmToken) return;

  const remindAt = computePostponeRemindAt(laterTime, now);
  const title = task.title || task.name || "リマインダー";
  await db.collection("reminders").add({
    uid,
    taskId,
    kind: "postponed",
    title,
    remindAt: admin.firestore.Timestamp.fromDate(remindAt),
    fcmToken: userData.fcmToken,
    notified: false,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

// 締切から各オフセット分だけ遡った通知時刻を計算する。計算結果が既に過去のものはスキップする
// （締切まで1時間しかないのに「3時間前」を設定した場合など、保存直後に即時通知が飛ぶのを防ぐ）。
// 除外時間帯(「通知を辞めてほしい時間」)にかぶる場合は、その除外時間帯が終わる時刻までずらす。
// ずらした結果が締切を過ぎるものは作らない（締切後の通知は、別途専用の通知を作る予定のため）。
function computeFixedReminderTimes(task, now, excludeTimes) {
  const deadline = computeCycleDeadline(task);
  if (!deadline) return [];

  return task.fixedReminders
    .map((offset) => {
      const minutes = toFixedReminderMinutes(offset);
      if (!minutes) return null;
      const remindAt = new Date(deadline.getTime() - minutes * 60 * 1000);
      return shiftPastExcludeTimes(remindAt, excludeTimes);
    })
    .filter(
      (remindAt) => remindAt && remindAt.getTime() > now.getTime() && remindAt.getTime() <= deadline.getTime()
    );
}

// ===== 締切までのカウントダウン通知（kind: "countdown"） =====
// 締切の4日前から、締切と同じ時刻に毎日1回届ける（設定は不要。「通知する」がオンの、期限のあるタスクが対象）。
// 文面は送信時に「締め切りまであと◯！」＋残りが2日以内なら声かけ（sendReminderNotifications）。
const COUNTDOWN_NOTIFY_DAYS = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

// 毎日繰り返すタスクは締切が常に1日以内に来るため、カウントダウン通知の対象にしない
// （毎日「あと1日」が届いてしまう）。
function shouldScheduleCountdownReminders(task) {
  return (
    !!task &&
    task.status !== "完了" &&
    task.enabled !== false &&
    task.repeat !== "daily" &&
    !!task.dueDate
  );
}

// 通知時刻を計算する。締切の「4日前・3日前・2日前・1日前」の同じ時刻。
// 時刻を決めていない（日付だけの）タスクは「通知してよい時間帯」の開始時刻（既定9:00）に届け、
// 期限当日の朝にも1回届ける（締切はその日の24:00なので、当日の朝が「あと◯時間」の最後の通知になる）。
// 除外時間帯(「通知を辞めてほしい時間」)にかぶる場合はずらし、ずらした結果が締切を過ぎるもの・過去のものは作らない。
function computeCountdownReminderTimes(task, now, settings) {
  const deadline = computeCycleDeadline(task);
  if (!deadline) return [];

  const hasTime = /^\d{1,2}:\d{1,2}$/.test(String(task.dueTime || ""));
  const base = hasTime ? deadline : computeDeadlineDate(task.dueDate, settings.startTime || "09:00");
  if (!base) return [];

  const lastDaysBefore = hasTime ? 1 : 0;
  const times = [];
  for (let daysBefore = COUNTDOWN_NOTIFY_DAYS; daysBefore >= lastDaysBefore; daysBefore--) {
    times.push(shiftPastExcludeTimes(new Date(base.getTime() - daysBefore * DAY_MS), settings.excludeTimes));
  }
  return times.filter((remindAt) => remindAt.getTime() > now.getTime() && remindAt.getTime() <= deadline.getTime());
}

// カウントダウン通知の未通知予約をすべて作り直す（固定リマインダーと同じく、タスクが書き込まれるたびに全消し→作り直し）。
async function regenerateCountdownReminders(uid, taskId, task, userData, now) {
  const existing = await db
    .collection("reminders")
    .where("uid", "==", uid)
    .where("taskId", "==", taskId)
    .where("kind", "==", "countdown")
    .where("notified", "==", false)
    .get();
  await Promise.all(existing.docs.map((d) => d.ref.delete()));

  if (!userData || !userData.fcmToken) return;

  const settings = userData.notificationSettings || {};
  if (settings.enabled === false) return;

  const remindTimes = computeCountdownReminderTimes(task, now, settings);
  if (remindTimes.length === 0) return;

  const title = task.title || task.name || "リマインダー";
  await Promise.all(
    remindTimes.map((remindAt) =>
      db.collection("reminders").add({
        uid,
        taskId,
        kind: "countdown",
        title,
        remindAt: admin.firestore.Timestamp.fromDate(remindAt),
        fcmToken: userData.fcmToken,
        notified: false,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      })
    )
  );
}

// 「必ず通知する時間」の未通知予約をすべて作り直す（タスク編集のたび、繰り返しタスクの次回期限への
// 更新のたびに呼ばれる。書き込みのたびに全消し→計算し直しの単純な方式にすることで、
// 繰り返しタスクが次の周回に進んでも自動的に新しい期限基準で再スケジュールされるようにする）。
async function regenerateFixedReminders(uid, taskId, task, userData, now) {
  const existing = await db
    .collection("reminders")
    .where("uid", "==", uid)
    .where("taskId", "==", taskId)
    .where("kind", "==", "fixed")
    .where("notified", "==", false)
    .get();
  await Promise.all(existing.docs.map((d) => d.ref.delete()));

  if (!userData || !userData.fcmToken) return;

  const excludeTimes = (userData.notificationSettings && userData.notificationSettings.excludeTimes) || [];
  const remindTimes = computeFixedReminderTimes(task, now, excludeTimes);
  if (remindTimes.length === 0) return;

  const title = task.title || task.name || "リマインダー";
  await Promise.all(
    remindTimes.map((remindAt) =>
      db.collection("reminders").add({
        uid,
        taskId,
        kind: "fixed",
        title,
        // 本文は送信直前(sendReminderNotifications)でラベル名・期限から組み立てるため、
        // ここでは持たない（古いbodyのまま送られてしまう事故を避けるため）。
        remindAt: admin.firestore.Timestamp.fromDate(remindAt),
        fcmToken: userData.fcmToken,
        notified: false,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      })
    )
  );
}

// うっかり防止リマインダー用：通知設定(①の許可時間帯・②の除外時間帯)に従って、
// 当日(JST)の候補時刻からランダムに1つ選ぶ。候補が無ければnullを返す。
function computeDailyReminderTime(settings, referenceDate) {
  const startMinutes = timeStringToMinutes(settings.startTime || "09:00");
  const endMinutes = timeStringToMinutes(settings.endTime || "21:00");
  if (startMinutes === endMinutes) return null;

  const { y, m, d } = getJstDateParts(referenceDate);
  const candidates = buildAllowedInstantsForJstDate(y, m, d, startMinutes, endMinutes, settings.excludeTimes, null);
  if (candidates.length === 0) return null;

  return candidates[Math.floor(Math.random() * candidates.length)];
}

// ユーザー単位のうっかり防止リマインダーの未通知予約を作り直す(毎日0:05の再生成時に呼ぶ)。
// タスクに紐付かないため kind: "daily" とし、taskIdは持たない
// (sendReminderNotifications側もkind: "daily"はタスクの存在チェックをスキップする)。
async function regenerateDailyReminder(uid, userData, now) {
  const existing = await db
    .collection("reminders")
    .where("uid", "==", uid)
    .where("kind", "==", "daily")
    .where("notified", "==", false)
    .get();
  await Promise.all(existing.docs.map((d) => d.ref.delete()));

  if (!userData || !userData.fcmToken) return;

  const settings = userData.notificationSettings || {};
  if (settings.enabled === false) return;

  const time = computeDailyReminderTime(settings, now);
  if (!time) {
    console.log(`許可時間帯が見つからずうっかり防止リマインダーをスキップ: uid=${uid}`);
    return;
  }

  await db.collection("reminders").add({
    uid,
    kind: "daily",
    title: pickRandomDailyReminderMessage(),
    body: "うっかり防止リマインダー",
    remindAt: admin.firestore.Timestamp.fromDate(time),
    fcmToken: userData.fcmToken,
    notified: false,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

// タスクの作成・更新・削除のたびに、そのタスクの固定リマインダー予約を作り直す
// （対象なら作り直す、対象外になったなら未通知分を消す）。
// 以前あったランダム通知(kind: "batch")の予約作成は廃止した。
exports.onTaskWritten = onDocumentWritten("users/{uid}/tasks/{taskId}", async (event) => {
  const { uid, taskId } = event.params;
  const after = event.data.after.exists ? event.data.after.data() : null;
  const now = new Date();

  const userSnap = await db.collection("users").doc(uid).get();
  const userData = userSnap.exists ? userSnap.data() : null;

  if (shouldScheduleFixedReminders(after)) {
    await regenerateFixedReminders(uid, taskId, after, userData, now);
  } else {
    // タスクが削除・完了・無効化になった、またはfixedRemindersが空になった場合は未通知分を止める
    const staleFixed = await db
      .collection("reminders")
      .where("uid", "==", uid)
      .where("taskId", "==", taskId)
      .where("kind", "==", "fixed")
      .where("notified", "==", false)
      .get();
    await Promise.all(staleFixed.docs.map((d) => d.ref.delete()));
  }

  if (shouldScheduleCountdownReminders(after)) {
    await regenerateCountdownReminders(uid, taskId, after, userData, now);
  } else {
    // タスクが削除・完了・無効化・毎日繰り返し・期限なしになった場合は、未通知のカウントダウン通知を止める
    const staleCountdown = await db
      .collection("reminders")
      .where("uid", "==", uid)
      .where("taskId", "==", taskId)
      .where("kind", "==", "countdown")
      .where("notified", "==", false)
      .get();
    await Promise.all(staleCountdown.docs.map((d) => d.ref.delete()));
  }
});

// 毎日0:05(JST)に、全ユーザーぶんのうっかり防止リマインダー(kind: "daily")を作り直す。
// （ランダム通知の廃止前は、ここでタスクごとのバッチ予約も作り直していた）
exports.regenerateReminderSchedules = onSchedule(
  {
    schedule: "5 0 * * *",
    timeZone: "Asia/Tokyo"
  },
  async () => {
    const now = new Date();
    const usersSnap = await db.collection("users").get();
    await Promise.all(usersSnap.docs.map((userDoc) => regenerateDailyReminder(userDoc.id, userDoc.data(), now)));
  }
);

exports.sendReminderNotifications = onSchedule(
  {
    schedule: "every 1 minutes",
    timeZone: "Asia/Tokyo"
  },
  async () => {
    const now = admin.firestore.Timestamp.now();

    const snapshot = await db
      .collection("reminders")
      .where("notified", "==", false)
      .where("remindAt", "<=", now)
      .limit(20)
      .get();

    if (snapshot.empty) return;

    const promises = snapshot.docs.map(async (doc) => {
      const data = doc.data();

      // ランダム通知(kind: "batch")は廃止した。廃止前に作られた予約は送らずに消すだけにする
      // （予約は最長でも1週間先までなので、廃止から1週間ほどたてばこの分岐は削除してよい）。
      if (data.kind === "batch") {
        await doc.ref.delete();
        return;
      }

      let notificationTitle = data.title || "リマインダー";
      // kind: "daily"（うっかり防止リマインダー、タスクに紐付かない）はdata.bodyをそのまま使う。
      // それ以外は下のif内で、ラベル名・期限から組み立て直す。
      let notificationBody = data.body || "うっかり防止リマインダー";
      let deadlineDate = null;

      // うっかり防止リマインダー(kind: "daily")はタスクに紐付かないため、タスクの存在・完了チェックは行わない。
      if (data.kind !== "daily") {
        const taskRef = db.collection("users").doc(data.uid).collection("tasks").doc(data.taskId);
        const taskSnap = await taskRef.get();
        const task = taskSnap.exists ? taskSnap.data() : null;

        if (!taskSnap.exists || task.status === "完了") {
          console.log("タスクが完了済み/削除済み。通知をキャンセルして削除。", doc.id);
          await doc.ref.delete();
          return;
        }

        notificationTitle = task.title || task.name || data.title || "リマインダー";
        const dueDateStr = task.dueDate || task.date;
        const deadlineText = formatDeadlineJa(dueDateStr, task.dueTime);
        deadlineDate = computeDeadlineDate(dueDateStr, task.dueTime);

        const userSnap = await db.collection("users").doc(data.uid).get();
        const labelNames = (userSnap.exists && userSnap.data().labelNames) || {};
        const labelName = resolveLabelName(task.color, labelNames);

        if (data.kind === "postponed") {
          // 「あとでやる」からの再通知：締め切り感を出さず、開くだけでOKという軽い文言にする
          // （ハードルを下げる狙い。重さを出す「締め切りが近づいています」はここでは使わない）。
          notificationBody = `${labelName}：${notificationTitle}\n開くだけでもOKだよ！`;
        } else {
          // 「締め切りまであと◯！／声かけ／ラベル名：タイトル／期限」の構成。残り時間は送信した時刻から計算する。
          // 声かけは残りが2日以内（全体量だけ確認しよう！）・2時間以内（もうやらないと！）のときだけ、画面のカウントダウンと同じ内容を添える。
          // 期限を持たないタスクは締め切り自体が無いため、ラベル名とタイトルだけにする。
          const cycleDeadline = computeCycleDeadline({ dueDate: dueDateStr, dueTime: task.dueTime });
          const minutesLeft = cycleDeadline ? Math.ceil((cycleDeadline.getTime() - now.toMillis()) / 60000) : 0;
          const headline = minutesLeft > 0 ? `締め切りまであと${formatTimeLeftJa(minutesLeft)}！` : "締め切りの時間です！";
          const hint = minutesLeft > 0 ? pickCountdownHint(minutesLeft) : null;
          notificationBody = deadlineText
            ? [headline, hint, `${labelName}：${notificationTitle}`, deadlineText].filter(Boolean).join("\n")
            : `${labelName}：${notificationTitle}`;
        }
      }

      if (data.fcmToken) {
        try {
          // notificationフィールドを使うとブラウザが自動表示し、SW側のonBackgroundMessageでの
          // 手動表示と重複して二重通知になるため、dataのみで送りSW側の表示に一本化する。
          // taskIdを含めるのは、SW側で「完了」「1時間後」のクイックアクションボタンを出すため
          // （kind: "daily" のうっかり防止リマインダーはタスクに紐付かないため含めない）。
          // reminderId（このremindersドキュメント自身のID）も併せて含める。
          // quickCompleteTaskが「この通知からの完了操作は既に処理済みか」を判定するための
          // 手がかりとして使う（二重タップ・SWからの再送で同じ完了が2回走るのを防ぐため）。
          const messagePayload = {
            title: notificationTitle,
            body: notificationBody
          };
          if (deadlineDate) {
            // SW側でNotificationのtimestampに使う（対応ブラウザ/OSではタイトル横の時刻表示に反映される）。
            // FCMのdataペイロードは文字列のみのため、Dateはミリ秒のepoch文字列にして渡す。
            messagePayload.dueAt = String(deadlineDate.getTime());
          }
          if (data.kind !== "daily" && data.taskId) {
            messagePayload.taskId = data.taskId;
            messagePayload.reminderId = doc.id;
          }

          await admin.messaging().send({
            data: messagePayload,
            token: data.fcmToken
          });
          console.log("通知送信成功:", doc.id);
        } catch (error) {
          console.error("通知送信失敗:", doc.id, "error:", error.message);
        }
      } else {
        console.log("fcmTokenがない。送信スキップ:", doc.id);
      }

      // 予約はタスク保存時・毎日0:05にまとめて作成済みなので、送信後はこの1件を消すだけでよい
      await doc.ref.delete();
    });

    await Promise.all(promises);
  }
);

// ===== 繰り返しタスクの自動繰り越し =====
// 繰り返しタスクを今回分の締切までに完了できなかった場合、締切を過ぎた時点で次回の期限へ進める
// （これまでは完了するまでdueDateが過去のまま残り、次の周回に進めなかった）。
// やらなかった回は users/{uid}/missedTasks に記録し、クライアント側の達成率計算(userStatusUtils.js)で
// 「ノルマには入るが完了ではない回」として数える（黙って進めるだけだと、サボった回が達成率から消えてしまうため）。

const REPEAT_VALUES = ["daily", "weekly", "monthly", "yearly"];

// missedTasksは達成率の集計(最大30日)にしか使わないため、それより古い回は記録しない
// （長期間放置されたdailyタスクで、1回の繰り越しに数百件の書き込みが発生するのを防ぐ）。
const MISSED_RECORD_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

exports.advanceOverdueRepeatingTasks = onSchedule(
  {
    schedule: "every 5 minutes",
    timeZone: "Asia/Tokyo"
  },
  async () => {
    const now = new Date();
    // repeatの単一フィールドインデックス(コレクショングループ範囲)が必要：firestore.indexes.jsonのfieldOverrides参照。
    const tasksSnap = await db.collectionGroup("tasks").where("repeat", "in", REPEAT_VALUES).get();

    const promises = tasksSnap.docs.map(async (taskDoc) => {
      const firstDeadline = computeCycleDeadline(taskDoc.data());
      if (!firstDeadline || now.getTime() <= firstDeadline.getTime()) return;

      const uid = taskDoc.ref.parent.parent.id;
      const taskId = taskDoc.id;

      // 締切ちょうどにユーザーが完了操作をした場合と競合しないよう、読み直し→判定→書き込みをトランザクションにする
      // （完了でdueDateが先に進んでいれば、読み直した時点で締切前になっているので何もしない）。
      const advanced = await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(taskDoc.ref);
        if (!snap.exists) return false;
        const task = snap.data();
        if (!REPEAT_VALUES.includes(task.repeat)) return false;

        let dueDate = task.dueDate;
        let deadline = computeCycleDeadline(task);
        const missedDueDates = [];
        // 何周も放置されていた場合は、締切が未来になる回までまとめて進める。
        while (deadline && now.getTime() > deadline.getTime()) {
          if (now.getTime() - deadline.getTime() <= MISSED_RECORD_WINDOW_MS) missedDueDates.push(dueDate);
          dueDate = computeNextDueDate(dueDate, task.repeat);
          deadline = computeCycleDeadline({ ...task, dueDate });
        }
        if (dueDate === task.dueDate) return false;

        missedDueDates.forEach((missedDueDate) => {
          // IDを「タスクID_その回の期限」で固定し、関数がリトライされても同じ回を二重に記録しないようにする。
          transaction.set(db.collection("users").doc(uid).collection("missedTasks").doc(`${taskId}_${missedDueDate}`), {
            originalTaskId: taskId,
            name: task.name || task.title || null,
            color: task.color || null,
            repeat: task.repeat,
            dueDate: missedDueDate,
            dueTime: task.dueTime || null,
            laterCount: Number(task.laterCount) || 0,
            missedAt: admin.firestore.FieldValue.serverTimestamp()
          });
        });

        // 完了時(quickCompleteTask)と同じく、後回しの状態は新しい周回に持ち越さない。
        // lastCompletedAtは「最後に完了した日時」の記録なので触らない。
        transaction.update(taskDoc.ref, {
          status: "未完了",
          dueDate,
          laterCount: 0,
          lastPostponedAt: null,
          laterTime: null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        return true;
      });

      if (!advanced) return;

      // fixedの予約は、このdueDate更新で発火するonTaskWrittenが新しい期限で作り直す。
      // 前の周回で「あとでやる」した再通知(kind: "postponed")だけはonTaskWrittenが扱わないため、ここで消す。
      const stalePostponed = await db
        .collection("reminders")
        .where("uid", "==", uid)
        .where("taskId", "==", taskId)
        .where("kind", "==", "postponed")
        .where("notified", "==", false)
        .get();
      await Promise.all(stalePostponed.docs.map((d) => d.ref.delete()));
    });

    await Promise.all(promises);
  }
);

// ===== 通知のクイックアクション（プッシュ通知のアクションボタンから、アプリを開かずに実行する） =====
// Service Worker（firebase-messaging-sw.js）がonCall経由でこれらを呼ぶ。呼び出し元はSW内で
// 復元したFirebase Authセッションのidトークンで認証されるため、request.auth.uidだけを信頼して
// そのユーザー自身のタスクだけを操作する（クライアントから渡されるuidは受け取らない）。
//
// completeTask / delayTaskWithLaterTime（react-app/src/services/taskService.js）と同じ処理内容を
// Admin SDK側で再実装したもの。挙動を変える場合は両方を揃えること。

// react-app/src/utils/dateUtils.js の toDateKey と同じ仕様だが、JSTで統一する必要があるため
// （Cloud Functionsの実行環境はJSTとは限らないが、ストリークは「JSTユーザーの日付感覚」に
// 合わせる必要がある）、getJstDateParts を使って組み立てる。
function toDateKeyJst(date) {
  const { y, m, d } = getJstDateParts(date);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// taskService.js の computeNextStreak と同じロジック（変更する場合は両方揃えること）。
function computeNextStreak({ lastDateKey, todayKey, yesterdayKey, currentStreak, longestStreak }) {
  if (lastDateKey === todayKey) {
    return { current: currentStreak, longest: longestStreak, changed: false };
  }

  const current = lastDateKey === yesterdayKey ? currentStreak + 1 : 1;
  const longest = Math.max(longestStreak, current);
  return { current, longest, changed: true };
}

// taskService.js の updateStreakOnCompletion と同じロジック（Admin SDK版）。
async function updateStreakOnCompletion(uid, now) {
  const todayKey = toDateKeyJst(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayKey = toDateKeyJst(yesterday);

  const userRef = db.collection("users").doc(uid);
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(userRef);
    const data = snap.exists ? snap.data() : {};
    const result = computeNextStreak({
      lastDateKey: data.streakLastDate || null,
      todayKey,
      yesterdayKey,
      currentStreak: Number(data.streakCurrent) || 0,
      longestStreak: Number(data.streakLongest) || 0
    });

    if (result.changed) {
      transaction.set(
        userRef,
        { streakCurrent: result.current, streakLongest: result.longest, streakLastDate: todayKey },
        { merge: true }
      );
    }
  });
}

// taskService.js の computeNextDueDate と同じ仕様（文字列→文字列の変換のみで「今」を参照しないため、
// 実行環境のタイムゾーンに依存せず安全に流用できる）。
function computeNextDueDate(dueDateStr, repeat) {
  const base = dueDateStr ? new Date(`${dueDateStr}T00:00:00`) : new Date();
  if (repeat === "daily") base.setDate(base.getDate() + 1);
  else if (repeat === "weekly") base.setDate(base.getDate() + 7);
  else if (repeat === "monthly") base.setMonth(base.getMonth() + 1);
  else if (repeat === "yearly") base.setFullYear(base.getFullYear() + 1);

  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, "0");
  const d = String(base.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// taskService.js の cancelPendingReminders と同じ仕様：そのタスクの未通知リマインダー
// （taskIdで一致する分すべて）を取り消す。
async function cancelAllPendingRemindersForTask(uid, taskId) {
  const snap = await db
    .collection("reminders")
    .where("uid", "==", uid)
    .where("taskId", "==", taskId)
    .where("notified", "==", false)
    .get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
}

// 通知の「完了」ボタン用：taskService.js の completeTask と同じ処理（ストリーク更新も含む）。
//
// 二重完了防止について：
// もともと `task.status === "完了"` を見るガードがあったが、実際には status に "完了" が
// 書き込まれる経路が存在しない（繰り返しタスクは完了のたびに "未完了" へ戻すし、繰り返しでない
// タスクは完了と同時にドキュメントごと削除される）ため、このガードは常に false で素通りしていた。
// 結果、通知のアクションボタンの二度押しや、Service Workerからの呼び出しがネットワーク不調で
// 再送された場合に、繰り返しタスクの dueDate が1サイクルではなく2サイクル分進んだり、
// completedTasks に重複した履歴が残ったりしていた。
//
// 修正：呼び出し元（Service Worker）に、その完了操作の元になった通知（reminders ドキュメント）の
// IDを reminderId として渡してもらい、「同じ reminderId で既に完了処理済みか」を判定する。
// これなら dueDate が既に次のサイクルへ進んでいても、"あの通知はもう処理済み" と正しく判定できる
// （dueDateだけを見る方法だと、進んだ後のdueDateが「たまたま今回のサイクルと一致するか」しか
// 判断できず、二重タップと次サイクルの正常な完了を区別できない）。
// また読み取り→判定→書き込みをトランザクションにすることで、ほぼ同時に2回呼ばれた場合も
// 片方は書き込み衝突でリトライされ、リトライ後に再読込した最新状態（＝もう片方が書いた
// lastActionedReminderId）を見て正しく「既に完了済み」と判定できるようにしている。
exports.quickCompleteTask = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "ログインが必要です");

  const uid = request.auth.uid;
  const taskId = request.data && request.data.taskId;
  if (!taskId) throw new HttpsError("invalid-argument", "taskIdが必要です");
  // 古いService Worker（この修正より前にキャッシュされたもの）はreminderIdを渡してこない。
  // その場合は二重完了ガードを判定できないので、これまで通りフェイルオープンにする。
  const reminderId = (request.data && request.data.reminderId) || null;

  const taskRef = db.collection("users").doc(uid).collection("tasks").doc(taskId);
  const completedId = `${taskId}_${Date.now()}`;
  const completedAt = new Date();

  const result = await db.runTransaction(async (transaction) => {
    const taskSnap = await transaction.get(taskRef);
    if (!taskSnap.exists) {
      return { ok: false, reason: "already-gone" };
    }

    const task = taskSnap.data();
    if (reminderId && task.lastActionedReminderId === reminderId) {
      return { ok: false, reason: "already-completed" };
    }

    transaction.set(db.collection("users").doc(uid).collection("completedTasks").doc(completedId), {
      ...task,
      originalTaskId: taskId,
      deletedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const isRepeating = !!task.repeat && task.repeat !== "none";
    if (isRepeating) {
      transaction.update(taskRef, {
        status: "未完了",
        dueDate: computeNextDueDate(task.dueDate, task.repeat),
        laterCount: 0,
        lastPostponedAt: null,
        laterTime: null,
        lastCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
        lastActionedReminderId: reminderId,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    } else {
      transaction.delete(taskRef);
    }

    return { ok: true };
  });

  if (!result.ok) return result;

  await cancelAllPendingRemindersForTask(uid, taskId);
  await updateStreakOnCompletion(uid, completedAt);

  return { ok: true };
});

// 通知の「1時間後」ボタン用：taskService.js の delayTaskWithLaterTime と同じ処理
// （通知からのクイック操作なので、時間帯の選択肢は出さず固定で1時間後扱いにする）。
// ステータス更新だけでは実際に1時間後の通知は飛ばないため、createPostponeReminderで
// 再通知の予約も合わせて作る（これが無かったのが元々の不具合）。
exports.quickPostponeTask = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "ログインが必要です");

  const uid = request.auth.uid;
  const taskId = request.data && request.data.taskId;
  if (!taskId) throw new HttpsError("invalid-argument", "taskIdが必要です");

  const taskRef = db.collection("users").doc(uid).collection("tasks").doc(taskId);
  const taskSnap = await taskRef.get();
  if (!taskSnap.exists) {
    return { ok: false, reason: "already-gone" };
  }
  const task = taskSnap.data();
  const laterTime = "通知から1時間後";
  const now = new Date();

  await taskRef.update({
    status: "後でやる",
    laterTime,
    laterCount: admin.firestore.FieldValue.increment(1),
    lastPostponedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const userSnap = await db.collection("users").doc(uid).get();
  await createPostponeReminder(uid, taskId, task, userSnap.exists ? userSnap.data() : null, laterTime, now);

  return { ok: true };
});

// アプリ内の「あとでやる」画面(PostponeTimeSelector)用。既存のdelayTaskWithLaterTimeは
// タスクのステータス更新だけで実際の再通知を作っていなかったため、quickPostponeTaskと同じ形に揃え、
// Cloud Functions側でステータス更新と再通知の予約(createPostponeReminder)をまとめて行う。
const POSTPONE_TIME_LABELS = ["10分後", "30分後", "1時間後", "今日の夜", "明日の朝"];

exports.postponeTask = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "ログインが必要です");

  const uid = request.auth.uid;
  const taskId = request.data && request.data.taskId;
  const laterTime = request.data && request.data.laterTime;
  if (!taskId) throw new HttpsError("invalid-argument", "taskIdが必要です");
  if (!POSTPONE_TIME_LABELS.includes(laterTime)) {
    throw new HttpsError("invalid-argument", "laterTimeの値が不正です");
  }

  const taskRef = db.collection("users").doc(uid).collection("tasks").doc(taskId);
  const taskSnap = await taskRef.get();
  if (!taskSnap.exists) {
    return { ok: false, reason: "already-gone" };
  }
  const task = taskSnap.data();
  const now = new Date();

  await taskRef.update({
    status: "後でやる",
    laterTime,
    laterCount: admin.firestore.FieldValue.increment(1),
    lastPostponedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const userSnap = await db.collection("users").doc(uid).get();
  await createPostponeReminder(uid, taskId, task, userSnap.exists ? userSnap.data() : null, laterTime, now);

  return { ok: true };
});

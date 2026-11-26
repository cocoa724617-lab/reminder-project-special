import { useEffect, useState } from "react";

// 一定のタイミングで「今」を更新し、呼び出し側を再レンダーさせるためのフック。
// getRepeatCycleStatus（繰り返しタスクの「次回の周回が来たら未完了に戻す」判定）や、締切までのカウントダウン
// （getCountdown）は new Date() を都度評価するだけなので、これが無いとページを開きっぱなしの間は表示が止まる。
// カウントダウンは分単位で表示するため、毎分00秒に合わせて更新する（一定間隔だと表示が最大でその分ずれる）。
export function useNow() {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    let timeoutId;
    function scheduleNextMinute() {
      timeoutId = setTimeout(() => {
        setNow(new Date());
        scheduleNextMinute();
      }, 60000 - (Date.now() % 60000));
    }
    scheduleNextMinute();
    return () => clearTimeout(timeoutId);
  }, []);

  return now;
}

import { describe, expect, it } from "vitest";
import { parseScheduling } from "../src/parser/scheduling.js";

// Synthetic HTML fixtures mirroring Bizneo /hub_page/scheduling structure
const schedulingFixture = `
<div class="hub-module-wrapper scheduling-hub">
  <div id="hub-scheduling">
    <div class="swiper">
      <div class="swiper-wrapper">
        <div class="swiper-slide">
          <div class="inner-card flex flex-col h-full !mb-0">
            <div class="day-header"><div class="day-header-text"><span class="day-name">Mon</span><span class="day-cypher">7</span></div></div>
            <div class="relative scheduling-content group h-full gap-y-1">
              <div class="group schedule-assigment is-aquamarine" data-timeline-drag-item="item_1" data-payload="{&quot;kind&quot;:&quot;schedule&quot;,&quot;shift_id&quot;:123,&quot;source_date&quot;:&quot;2026-09-07&quot;,&quot;source_user_id&quot;:42}">
                <span class="h3">09:00 &nbsp; - &nbsp; 14:00</span>
                <span class="h3">15:00 &nbsp; - &nbsp; 18:00</span>
                <span class="day-name">Standard shift</span>
              </div>
              <a href="/time-attendance/schedule/42?date=2026-09-07"></a>
            </div>
          </div>
        </div>
        <div class="swiper-slide">
          <div class="inner-card flex flex-col h-full !mb-0">
            <div class="day-header"><div class="day-header-text"><span class="day-name">Tue</span><span class="day-cypher">8</span></div></div>
            <div class="relative scheduling-content group h-full gap-y-1">
              <div class="group schedule-assigment is-red public-holiday is-holiday">
                <b class="day-name">Local Holiday</b>
              </div>
              <div class="group schedule-assigment is-aquamarine" data-timeline-drag-item="item_2" data-payload="{&quot;kind&quot;:&quot;shift&quot;,&quot;shift_id&quot;:123,&quot;source_date&quot;:&quot;2026-09-08&quot;,&quot;source_user_id&quot;:42}">
                <span class="h3">8h</span>
                <span class="day-name">Standard shift</span>
              </div>
              <a href="/time-attendance/schedule/42?date=2026-09-08"></a>
            </div>
          </div>
        </div>
        <div class="swiper-slide">
          <div class="inner-card flex flex-col h-full !mb-0">
            <div class="day-header weekend"><div class="day-header-text"><span class="day-name">Sat</span><span class="day-cypher">12</span></div></div>
            <div class="relative scheduling-content group h-full gap-y-1">
              <div class="group schedule-assigment is-striped is-aquamarine" data-timeline-drag-item="day-off" data-payload="{&quot;kind&quot;:&quot;schedule&quot;,&quot;source_date&quot;:&quot;2026-09-12&quot;,&quot;source_user_id&quot;:42}">
                <b>Rest day</b>
              </div>
              <a href="/time-attendance/schedule/42?date=2026-09-12"></a>
            </div>
          </div>
        </div>
        <div class="swiper-slide">
          <div class="inner-card flex flex-col h-full !mb-0">
            <div class="day-header"><div class="day-header-text"><span class="day-name">Mon</span><span class="day-cypher">21</span></div></div>
            <div class="relative scheduling-content group h-full gap-y-1">
              <div class="group schedule-assigment is-purple is-absence" data-payload="{&quot;kind&quot;:&quot;absence&quot;,&quot;source_date&quot;:&quot;2026-12-21&quot;,&quot;source_user_id&quot;:42}">
                <b>Vacation</b>
              </div>
              <div class="group schedule-assigment is-aquamarine" data-payload="{&quot;kind&quot;:&quot;shift&quot;,&quot;shift_id&quot;:123,&quot;source_date&quot;:&quot;2026-12-21&quot;,&quot;source_user_id&quot;:42}">
                <span class="h3">8h</span>
                <span class="day-name">Standard shift</span>
              </div>
              <a href="/time-attendance/schedule/42?date=2026-12-21"></a>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>`;

describe("parseScheduling", () => {
  it("parses a normal working day and computes scheduled minutes from time ranges", () => {
    const parsed = parseScheduling(schedulingFixture, "2026-09-07");
    expect(parsed).toEqual({ found: true, isDayOff: false, scheduledMinutes: 480 });
  });

  it("detects public holidays even when a shift card is also present", () => {
    const parsed = parseScheduling(schedulingFixture, "2026-09-08");
    expect(parsed).toEqual({ found: true, isDayOff: true, scheduledMinutes: 0, reason: "holiday" });
  });

  it("detects rest days", () => {
    const parsed = parseScheduling(schedulingFixture, "2026-09-12");
    expect(parsed).toEqual({ found: true, isDayOff: true, scheduledMinutes: 0, reason: "rest" });
  });

  it("detects full-day vacation or absence cards even alongside a shift card", () => {
    const parsed = parseScheduling(schedulingFixture, "2026-12-21");
    expect(parsed).toEqual({ found: true, isDayOff: true, scheduledMinutes: 0, reason: "absence" });
  });

  it("detects Spanish vacation labels without explicit absence classes", () => {
    const html = `
      <div class="swiper-slide">
        <div class="group schedule-assigment is-orange">
          <b class="day-name">Vacaciones de Navidad</b>
        </div>
        <a href="/time-attendance/schedule/42?date=2026-12-24"></a>
      </div>`;
    expect(parseScheduling(html, "2026-12-24")).toEqual({
      found: true,
      isDayOff: true,
      scheduledMinutes: 0,
      reason: "absence"
    });
  });

  it("does not flag partial-day absences alongside working time ranges as a full day off", () => {
    const html = `
      <div class="swiper-slide">
        <div class="group schedule-assigment is-purple is-absence" data-payload="{&quot;kind&quot;:&quot;absence&quot;,&quot;source_date&quot;:&quot;2026-12-22&quot;}">
          <b>Medical appointment</b>
          <span>09:00 - 11:00</span>
        </div>
        <div class="group schedule-assigment is-aquamarine" data-payload="{&quot;kind&quot;:&quot;schedule&quot;,&quot;source_date&quot;:&quot;2026-12-22&quot;}">
          <span class="h3">11:00 - 16:00</span>
        </div>
        <a href="/time-attendance/schedule/42?date=2026-12-22"></a>
      </div>`;
    expect(parseScheduling(html, "2026-12-22")).toEqual({
      found: true,
      isDayOff: false,
      scheduledMinutes: 300
    });
  });

  it("does not falsely treat a normal working shift mentioning vacation as a day off", () => {
    const html = `
      <div class="swiper-slide">
        <div class="group schedule-assigment is-aquamarine" data-payload="{&quot;kind&quot;:&quot;schedule&quot;,&quot;source_date&quot;:&quot;2026-07-15&quot;}">
          <span class="h3">09:00 - 15:00</span>
          <b>Turno vacaciones verano</b>
        </div>
        <a href="/time-attendance/schedule/42?date=2026-07-15"></a>
      </div>`;
    expect(parseScheduling(html, "2026-07-15")).toEqual({
      found: true,
      isDayOff: false,
      scheduledMinutes: 360
    });
  });

  it("returns found: false when the requested date is absent or HTML is empty", () => {
    expect(parseScheduling(schedulingFixture, "2026-01-01")).toEqual({ found: false });
    expect(parseScheduling("", "2026-12-21")).toEqual({ found: false });
  });
});

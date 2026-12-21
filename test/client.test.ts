import { describe, expect, it, vi } from "vitest";
import { BizneoClient, NotAuthenticatedError } from "../src/client.js";
import { defaultConfig } from "../src/config.js";

const workingChrono = `
  <div id="chronometer-wrapper"><form id="chrono-form-default_chrono" hx-put="/chrono/42">
    <input name="_csrf_token" value="token"><input name="shift_id" value="shift">
    <input name="kind" type="hidden" value="rest"><span data-timer data-from="2026-09-07 08:00:00"></span>
    <button type="submit" name="pause" value="123" data-gtm-action="chrono pause">Comida (60 min.)</button>
  </form></div>`;

const workingChronoNoPause = `
  <div id="chronometer-wrapper"><form id="chrono-form-default_chrono" hx-put="/chrono/42">
    <input name="_csrf_token" value="token"><input name="shift_id" value="shift">
    <input name="kind" type="hidden" value="rest"><span data-timer data-from="2026-09-07 08:00:00"></span>
  </form></div>`;

const pausedChrono = `
  <div id="chronometer-wrapper"><form id="chrono-form-hub_chrono" hx-put="/chrono/42">
    <input name="_csrf_token" value="token"><input name="shift_id" value="shift">
    <button type="submit" name="pause" value="99" data-gtm-action="chrono stop rest">Resume</button>
    <span data-timer data-from="2026-09-07 08:00:00"></span>
  </form></div>`;

const stoppedChrono = `
  <div id="chronometer-wrapper"><form id="chrono-form-default_chrono" hx-post="/chrono">
    <input name="_csrf_token" value="token"><input name="user_id" value="42">
    <input name="shift_id" value="shift">
  </form></div>`;

function response(body: string): Response {
  return new Response(body, { status: 200 });
}

describe("BizneoClient.performChrono", () => {
  it("matches Bizneo's pause request by sending rest with pause ID", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response(workingChrono))
      .mockResolvedValueOnce(response(pausedChrono));

    await new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" }).performChrono("pause");

    const request = fetchMock.mock.calls[1]?.[1];
    const body = request?.body as URLSearchParams;
    expect(body.get("kind")).toBe("rest");
    expect(body.get("pause")).toBe("123");
    expect(request?.headers).toMatchObject({
      "HX-Current-URL": "https://tenant.bizneohr.com/",
      "HX-Trigger": "chrono-form-default_chrono"
    });
    fetchMock.mockRestore();
  });

  it("throws when trying to pause without available pause option", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response(workingChronoNoPause));

    await expect(new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" }).performChrono("pause"))
      .rejects.toThrow();

    fetchMock.mockRestore();
  });

  it("sends the pause id when resuming", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response(pausedChrono))
      .mockResolvedValueOnce(response(workingChrono));

    await new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" }).performChrono("resume");

    const request = fetchMock.mock.calls[1]?.[1];
    const body = request?.body as URLSearchParams;
    expect(body.get("kind")).toBe("working_time");
    expect(body.get("pause")).toBe("99");
    expect(request?.headers).toMatchObject({ "HX-Trigger": "chrono-form-hub_chrono" });
    fetchMock.mockRestore();
  });

  it("matches Bizneo's checkOut request by sending rest without pause ID", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response(workingChrono))
      .mockResolvedValueOnce(response(stoppedChrono));

    await new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" }).performChrono("checkOut");

    const request = fetchMock.mock.calls[1]?.[1];
    const body = request?.body as URLSearchParams;
    expect(body.get("kind")).toBe("rest");
    expect(body.has("pause")).toBe(false);
    expect(request?.headers).toMatchObject({ "HX-Trigger": "chrono-form-default_chrono" });
    fetchMock.mockRestore();
  });

  it("matches Bizneo's checkIn request via POST /chrono", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(response(stoppedChrono))
      .mockResolvedValueOnce(response(workingChrono));

    await new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" }).performChrono("checkIn");

    const [url, request] = fetchMock.mock.calls[1] ?? [];
    expect(url).toBe("https://tenant.bizneohr.com/chrono");
    expect(request?.method).toBe("POST");
    const body = request?.body as URLSearchParams;
    expect(body.get("kind")).toBe("working_time");
    expect(body.get("user_id")).toBe("42");
    fetchMock.mockRestore();
  });

  it("fetches and parses /hub_page/scheduling for day-off detection", async () => {
    const schedulingHtml = `
      <div class="swiper-slide">
        <div class="group schedule-assigment is-striped is-aquamarine" data-timeline-drag-item="day-off">
          <b>Rest day</b>
        </div>
        <a href="/time-attendance/schedule/42?date=2026-12-21"></a>
      </div>`;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response(schedulingHtml));

    const result = await new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" }).fetchScheduling("2026-12-21");

    const [url, request] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://tenant.bizneohr.com/hub_page/scheduling");
    expect(request?.headers).toMatchObject({
      "HX-Current-URL": "https://tenant.bizneohr.com/",
      "HX-Request": "true",
      "X-No-Layout": "true"
    });
    expect(result).toEqual({ found: true, isDayOff: true, scheduledMinutes: 0, reason: "rest" });
    fetchMock.mockRestore();
  });

  it("throws NotAuthenticatedError on HTTP 302, 401, or login HTML", async () => {
    const client = new BizneoClient({ ...defaultConfig(), tenant: "tenant", userId: "42" });

    const fetchMock302 = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", { status: 302 }));
    await expect(client.fetchChrono()).rejects.toBeInstanceOf(NotAuthenticatedError);
    fetchMock302.mockRestore();

    const fetchMock401 = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", { status: 401 }));
    await expect(client.fetchChrono()).rejects.toBeInstanceOf(NotAuthenticatedError);
    fetchMock401.mockRestore();

    const fetchMockLogin = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response('<form id="new_user">Sign in to your account</form>'));
    await expect(client.fetchChrono()).rejects.toBeInstanceOf(NotAuthenticatedError);
    fetchMockLogin.mockRestore();

    const fetchMockSched302 = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", { status: 302 }));
    await expect(client.fetchScheduling("2026-12-21")).rejects.toBeInstanceOf(NotAuthenticatedError);
    fetchMockSched302.mockRestore();
  });
});
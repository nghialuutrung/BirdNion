use tauri::{Manager, PhysicalPosition, PhysicalSize, WebviewWindow};
use windows_sys::Win32::Graphics::Dwm::{
    DwmEnableBlurBehindWindow, DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    DWM_BB_BLURREGION, DWM_BB_ENABLE, DWM_BLURBEHIND,
};
use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject};

pub(super) fn tray_icon_size(app: &tauri::AppHandle) -> u32 {
    let Some(window) = app.get_webview_window("main") else { return 16 };
    let monitor = app.tray_by_id("main-tray")
        .and_then(|tray| tray.rect().ok().flatten())
        .and_then(|rect| {
            let p = rect.position.to_physical::<i32>(1.0);
            window.monitor_from_point(f64::from(p.x), f64::from(p.y)).ok().flatten()
        });
    let scale = monitor.as_ref().map(|m| m.scale_factor())
        .or_else(|| window.scale_factor().ok()).unwrap_or(1.0);
    (16.0 * scale).round().clamp(16.0, 96.0) as u32
}

pub(super) fn decorate(window: &WebviewWindow) {
    let rounded = window.hwnd().is_ok_and(|hwnd| unsafe {
        DwmSetWindowAttribute(
            hwnd.0,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            std::ptr::from_ref(&DWMWCP_ROUND).cast(),
            std::mem::size_of_val(&DWMWCP_ROUND) as u32,
        ) >= 0
    });
    if window.label() == "main" {
        let _ = window.set_shadow(rounded);
        if !rounded && enable_transparent_frame(window) {
            let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            let _ = window.eval(
                "document.documentElement.dataset.popoverShadow = 'css'; window.dispatchEvent(new Event('birdnion-popover-chrome'));",
            );
            return;
        }
    }
    let applied = if window.label() == "settings" {
        window_vibrancy::apply_mica(window, None)
    } else {
        window_vibrancy::apply_acrylic(window, Some((96, 96, 96, 50)))
    };
    if applied.is_ok()
        && window
            .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
            .is_ok()
    {
        let material = if window.label() == "settings" {
            "mica"
        } else {
            "acrylic"
        };
        let _ = window.eval(&format!(
            "document.documentElement.dataset.windowsMaterial = '{material}'"
        ));
    }
}

fn enable_transparent_frame(window: &WebviewWindow) -> bool {
    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    // SAFETY: DWM copies the region; release the GDI handle after the call.
    unsafe {
        let region = CreateRectRgn(0, 0, -1, -1);
        if region.is_null() {
            return false;
        }
        let blur = DWM_BLURBEHIND {
            dwFlags: DWM_BB_ENABLE | DWM_BB_BLURREGION,
            fEnable: 1,
            hRgnBlur: region,
            fTransitionOnMaximized: 0,
        };
        let result = DwmEnableBlurBehindWindow(hwnd.0, &blur);
        DeleteObject(region);
        result >= 0
    }
}

pub(super) fn anchor_popover(window: &WebviewWindow) {
    let app = window.app_handle();
    let tray = app
        .tray_by_id("main-tray")
        .and_then(|tray| tray.rect().ok().flatten());
    let anchor = tray.map(|rect| {
        (
            rect.position.to_physical::<i32>(1.0),
            rect.size.to_physical::<u32>(1.0),
        )
    });
    let monitor = anchor
        .and_then(|(p, s)| {
            window
                .monitor_from_point(
                    f64::from(p.x) + f64::from(s.width) / 2.0,
                    f64::from(p.y) + f64::from(s.height) / 2.0,
                )
                .ok()
                .flatten()
        })
        .or_else(|| window.current_monitor().ok().flatten());
    let (Some(monitor), Ok(size)) = (monitor, window.outer_size()) else {
        return;
    };
    let scale = monitor.scale_factor();
    let gap = (12.0 * scale).round() as i32;
    let work = monitor.work_area();
    let (upper_left, area) = (work.position, work.size);
    let target_scale = window.scale_factor().unwrap_or(scale);
    let size = size.to_logical::<f64>(target_scale).to_physical(scale);
    let (x, y) = popover_position(upper_left, area, size, anchor, gap);
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

fn clamp_to_work_area(position: i32, start: i32, length: u32, window: u32) -> i32 {
    position.clamp(start, start + length.saturating_sub(window) as i32)
}

fn popover_position(
    start: PhysicalPosition<i32>,
    area: PhysicalSize<u32>,
    size: PhysicalSize<u32>,
    tray: Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>,
    gap: i32,
) -> (i32, i32) {
    let right = start.x + area.width as i32;
    let bottom = start.y + area.height as i32;
    let (x, y) = match tray {
        Some((p, s)) => {
            let center_x = p.x + s.width as i32 / 2;
            let center_y = p.y + s.height as i32 / 2;
            if center_x < start.x {
                (start.x + gap, center_y - size.height as i32 / 2)
            } else if center_x >= right {
                (
                    right - gap - size.width as i32,
                    center_y - size.height as i32 / 2,
                )
            } else if center_y < start.y {
                (center_x - size.width as i32 / 2, start.y + gap)
            } else {
                (
                    center_x - size.width as i32 / 2,
                    p.y.min(bottom) - gap - size.height as i32,
                )
            }
        }
        None => (
            right - gap - size.width as i32,
            bottom - gap - size.height as i32,
        ),
    };
    let clamp_inset = |point, origin, extent: u32, window| {
        let inset = gap.min((extent.saturating_sub(window) / 2) as i32);
        clamp_to_work_area(point, origin + inset, extent - 2 * inset as u32, window)
    };
    (
        clamp_inset(x, start.x, area.width, size.width),
        clamp_inset(y, start.y, area.height, size.height),
    )
}

pub(super) fn position_panel(main: &WebviewWindow, panel: &WebviewWindow) {
    let (Ok(pos), Ok(main_size), Ok(panel_size), Some(monitor)) = (
        main.outer_position(),
        main.outer_size(),
        panel.outer_size(),
        main.current_monitor().ok().flatten(),
    ) else {
        return;
    };
    let area = monitor.work_area();
    let gap = (4.0 * monitor.scale_factor()).round() as i32;
    let right = pos.x + main_size.width as i32 + gap;
    let left = pos.x - gap - panel_size.width as i32;
    let right_edge = area.position.x + area.size.width as i32;
    let x = if right + panel_size.width as i32 <= right_edge
        || right_edge - right >= pos.x - gap - area.position.x
    {
        right
    } else {
        left
    };
    let _ = panel.set_position(PhysicalPosition::new(
        clamp_to_work_area(x, area.position.x, area.size.width, panel_size.width),
        clamp_to_work_area(pos.y, area.position.y, area.size.height, panel_size.height),
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchors_above_bottom_tray_and_clamps_to_negative_origin_monitor() {
        let start = PhysicalPosition::new(-1920, 0);
        let area = PhysicalSize::new(1920, 1040);
        let size = PhysicalSize::new(630, 600);
        let tray = Some((PhysicalPosition::new(-40, 1040), PhysicalSize::new(30, 30)));
        assert_eq!(popover_position(start, area, size, tray, 12), (-642, 428));
    }

    #[test]
    fn keeps_popover_inside_top_taskbar_work_area() {
        let start = PhysicalPosition::new(0, 48);
        let area = PhysicalSize::new(1600, 852);
        let size = PhysicalSize::new(420, 480);
        let tray = Some((PhysicalPosition::new(1560, 0), PhysicalSize::new(32, 48)));
        assert_eq!(popover_position(start, area, size, tray, 8), (1172, 56));
    }
}

use image::{ImageEncoder, RgbaImage, codecs::png::PngEncoder};
use std::{ffi::c_void, mem::size_of, ptr, slice};
use windows::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC,
        CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, GetMonitorInfoW,
        HGDIOBJ, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromPoint, ReleaseDC, SRCCOPY,
        SelectObject,
    },
    UI::WindowsAndMessaging::GetCursorPos,
};

pub fn bounds_under_cursor() -> Result<RECT, String> {
    let mut point = POINT::default();
    let mut monitor = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        GetCursorPos(&mut point).map_err(|error| error.to_string())?;
        if !GetMonitorInfoW(
            MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST),
            &mut monitor,
        )
        .as_bool()
        {
            return Err("Cannot find the display under the pointer".into());
        }
    }

    Ok(monitor.rcMonitor)
}

pub fn screen(bounds: RECT) -> Result<RgbaImage, String> {
    let width = bounds.right - bounds.left;
    let height = bounds.bottom - bounds.top;
    let length = i64::from(width) * i64::from(height) * 4;
    if width <= 0 || height <= 0 || length > 320_000_000 {
        return Err("Invalid display dimensions".into());
    }

    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut pixels: *mut c_void = ptr::null_mut();
    let bytes = unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("Cannot open the display for capture".into());
        }
        let result = (|| {
            let memory = CreateCompatibleDC(Some(screen));
            if memory.is_invalid() {
                return Err("Cannot create the capture surface".to_string());
            }
            let result = (|| {
                let bitmap =
                    CreateDIBSection(Some(screen), &info, DIB_RGB_COLORS, &mut pixels, None, 0)
                        .map_err(|error| error.to_string())?;
                let bitmap = HGDIOBJ(bitmap.0);
                let previous = SelectObject(memory, bitmap);
                let result = if previous.is_invalid() || pixels.is_null() {
                    Err("Cannot select the capture surface".to_string())
                } else {
                    BitBlt(
                        memory,
                        0,
                        0,
                        width,
                        height,
                        Some(screen),
                        bounds.left,
                        bounds.top,
                        SRCCOPY | CAPTUREBLT,
                    )
                    .and_then(|()| GdiFlush().ok())
                    .map(|()| slice::from_raw_parts(pixels.cast::<u8>(), length as usize).to_vec())
                    .map_err(|error| error.to_string())
                };
                if !previous.is_invalid() {
                    SelectObject(memory, previous);
                }
                let _ = DeleteObject(bitmap);
                result
            })();
            let _ = DeleteDC(memory);
            result
        })();
        ReleaseDC(None, screen);
        result?
    };
    let mut bytes = bytes;
    for pixel in bytes.chunks_exact_mut(4) {
        pixel.swap(0, 2);
        pixel[3] = 255;
    }
    RgbaImage::from_raw(width as u32, height as u32, bytes)
        .ok_or_else(|| "Invalid capture buffer".into())
}

pub fn crop(image: &RgbaImage, area: [f64; 4]) -> Result<RgbaImage, String> {
    let [left, top, right, bottom] = area;
    if !area.into_iter().all(|edge| (0.0..=1.0).contains(&edge)) || right <= left || bottom <= top {
        return Err("Invalid capture bounds".into());
    }
    let width = f64::from(image.width());
    let height = f64::from(image.height());
    let x = (left * width).floor() as u32;
    let y = (top * height).floor() as u32;
    let w = (right * width).ceil() as u32 - x;
    let h = (bottom * height).ceil() as u32 - y;
    if w < 2 || h < 2 {
        return Err("Capture is too small".into());
    }
    Ok(image::imageops::crop_imm(image, x, y, w, h).to_image())
}

pub fn png(image: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|error| error.to_string())?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalized_selection_fills_physical_pixels() {
        let image = RgbaImage::from_fn(125, 150, |x, y| image::Rgba([x as u8, y as u8, 0, 255]));
        let selected = crop(&image, [0.125, 0.125, 0.99, 1.0]).unwrap();
        assert_eq!(selected.dimensions(), (109, 132));
        assert_eq!(selected[(0, 0)].0, [15, 18, 0, 255]);
        assert_eq!(selected[(108, 131)].0, [123, 149, 0, 255]);
        assert!(crop(&image, [0.5, 0.0, 0.501, 1.0]).is_err());
        assert!(crop(&image, [f64::NAN, 0.0, 1.0, 1.0]).is_err());
        assert!(crop(&image, [0.0, -0.5, 1.0, 1.0]).is_err());
        assert_eq!(
            image::load_from_memory(&png(&selected).unwrap())
                .unwrap()
                .into_rgba8(),
            selected
        );
    }
}

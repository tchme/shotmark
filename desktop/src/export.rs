use arboard::{Clipboard, ImageData};
use image::RgbaImage;
use std::{
    borrow::Cow,
    io::{self, Write},
    path::Path,
    thread,
    time::Duration,
};

pub fn png(bytes: &[u8]) -> Result<RgbaImage, String> {
    if bytes.len() < 24
        || bytes.len() > 128 * 1024 * 1024
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || &bytes[12..16] != b"IHDR"
    {
        return Err("Invalid PNG".into());
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 80_000_000 {
        return Err("Invalid PNG dimensions".into());
    }
    image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map(|image| image.into_rgba8())
        .map_err(|error| error.to_string())
}

pub fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing destination directory"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn retry(mut attempt: impl FnMut() -> Result<(), String>) -> Result<(), String> {
    if attempt().is_err() {
        thread::sleep(Duration::from_millis(120));
        attempt()?;
    }
    Ok(())
}

pub fn copy(image: &RgbaImage) -> Result<(), String> {
    retry(|| {
        let mut clipboard = Clipboard::new().map_err(|error| error.to_string())?;
        clipboard
            .set_image(ImageData {
                width: image.width() as usize,
                height: image.height() as usize,
                bytes: Cow::Borrowed(image.as_raw()),
            })
            .map_err(|error| error.to_string())?;
        let copy = clipboard.get_image().map_err(|error| error.to_string())?;
        if copy.width == image.width() as usize
            && copy.height == image.height() as usize
            && &*copy.bytes == image.as_raw()
        {
            Ok(())
        } else {
            Err("Clipboard did not receive the PNG".into())
        }
    })
}

pub fn copy_text(text: &str) -> Result<(), String> {
    retry(|| {
        let mut clipboard = Clipboard::new().map_err(|error| error.to_string())?;
        clipboard
            .set_text(text)
            .map_err(|error| error.to_string())?;
        let copy = clipboard.get_text().map_err(|error| error.to_string())?;
        if copy.replace("\r\n", "\n") == text.replace("\r\n", "\n") {
            Ok(())
        } else {
            Err("Clipboard did not receive OCR text".into())
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn atomic_export_replaces_file_and_cleans_failed_write() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("test.png");
        fs::write(&output, b"old").unwrap();
        let image = RgbaImage::from_pixel(2, 2, image::Rgba([80, 85, 90, 255]));
        let bytes = crate::capture::png(&image).unwrap();
        assert_eq!(png(&bytes).unwrap(), image);
        assert!(png(&bytes[..22]).is_err());
        assert!(png(&bytes[..24]).is_err());
        persist(&output, &bytes).unwrap();
        assert_eq!(fs::read(output).unwrap(), bytes);
        let denied = dir.path().join("folder.png");
        fs::create_dir(&denied).unwrap();
        assert!(persist(&denied, &bytes).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn write_retries_once() {
        let mut count = 0;
        assert!(
            retry(|| {
                count += 1;
                if count == 1 {
                    Err("busy".into())
                } else {
                    Ok(())
                }
            })
            .is_ok()
        );
        assert_eq!(count, 2);
    }
}

//! `cdr-view` — desktop inspector for CorelDRAW documents.

mod app;

use anyhow::Result;

fn main() -> Result<()> {
    let native_options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1280.0, 800.0])
            .with_min_inner_size([900.0, 600.0])
            .with_title("cdr-view — CorelDRAW Inspector"),
        ..Default::default()
    };

    eframe::run_native(
        "cdr-view",
        native_options,
        Box::new(|cc| Ok(Box::new(app::CdrViewApp::new(cc)))),
    )
    .map_err(|e| anyhow::anyhow!("failed to start UI: {e}"))?;

    Ok(())
}

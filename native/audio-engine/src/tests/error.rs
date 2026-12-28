use super::*;
use anyhow::anyhow;

#[test]
fn explicit_kind_wins_over_misleading_message() {
    let error = Err::<(), _>(anyhow!("network timeout in decoder text"))
        .with_audio_kind(AudioErrorKind::DecodeFailed)
        .unwrap_err();

    assert!(matches!(
        AudioErrorKind::classify(&error),
        AudioErrorKind::DecodeFailed
    ));
}

#[test]
fn arbitrary_message_is_not_classified_by_keywords() {
    let error = anyhow!("network timeout not found");

    assert!(matches!(
        AudioErrorKind::classify(&error),
        AudioErrorKind::Other
    ));
}

#[test]
fn io_not_found_is_source_not_found() {
    let error = anyhow::Error::new(std::io::Error::from(ErrorKind::NotFound));

    assert!(matches!(
        AudioErrorKind::classify(&error),
        AudioErrorKind::SourceNotFound
    ));
}

#[test]
fn typed_http_errors_have_stable_categories() {
    let missing = anyhow::Error::new(AudioError::Http(HttpError::Status(404)));
    let transport = anyhow::Error::new(AudioError::Http(HttpError::Transport("x".into())));

    assert!(matches!(
        AudioErrorKind::classify(&missing),
        AudioErrorKind::HttpStatus(404)
    ));
    assert!(matches!(
        AudioErrorKind::classify(&transport),
        AudioErrorKind::NetworkUnreachable
    ));
}

#[test]
fn cpal_errors_are_device_errors() {
    let error = anyhow::Error::new(cpal::Error::from(cpal::ErrorKind::DeviceBusy));

    assert!(matches!(
        AudioErrorKind::classify(&error),
        AudioErrorKind::Device
    ));
}

#[test]
fn range_denial_text_is_recognized_before_eio() {
    let denied = std::io::Error::other("HTTP error: HTTP error status: 403");

    assert_eq!(
        AudioErrorKind::input_error(&denied, true),
        AudioErrorKind::HttpStatus(403)
    );
}

#[test]
fn unclassified_local_read_failure_is_source_read_failed() {
    let broken = std::io::Error::other("disk smoke");

    assert_eq!(
        AudioErrorKind::input_error(&broken, false),
        AudioErrorKind::SourceReadFailed
    );
    assert_eq!(
        AudioErrorKind::input_error(&broken, true),
        AudioErrorKind::NetworkUnreachable
    );
}

#[test]
fn reconnect_timeout_text_maps_to_network_timeout() {
    let timeout = std::io::Error::other("HTTP reconnect timeout");

    assert_eq!(
        AudioErrorKind::input_error(&timeout, true),
        AudioErrorKind::NetworkTimeout
    );
}

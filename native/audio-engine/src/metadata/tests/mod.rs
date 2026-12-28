use super::*;

#[test]
fn common_tags_are_matched_case_insensitively() {
    let dict = HashMap::from([
        ("TITLE".to_string(), "Track".to_string()),
        ("Album_Artist".to_string(), "Artist".to_string()),
        ("TRACK".to_string(), "7".to_string()),
    ]);

    let tags = extract_tags(&dict);
    assert_eq!(tags.title.as_deref(), Some("Track"));
    assert_eq!(tags.artist.as_deref(), Some("Artist"));
    assert_eq!(tags.track, Some(7));
}

#[test]
fn r128_track_gain_has_priority_and_uses_fixed_point_units() {
    let dict = HashMap::from([
        ("R128_TRACK_GAIN".to_string(), "-1536".to_string()),
        ("replaygain_track_gain".to_string(), "-3.00 dB".to_string()),
    ]);

    assert_eq!(extract_replay_gain(&dict), Some(-6.0));
}

#[test]
fn decibels_are_converted_to_linear_gain() {
    assert!((db_to_linear(-6.0) - 0.501_187_2).abs() < 0.000_001);
}

#[test]
fn track_number_with_total_is_parsed_from_slash_form() {
    // MP4/M4A 的 trkn 与 MP3 的 TRCK 常写成「序号/总数」，ffmpeg 原样输出整串
    let dict = HashMap::from([("track".to_string(), "1/17".to_string())]);

    assert_eq!(extract_tags(&dict).track, Some(1));
}

#[test]
fn track_number_tolerates_spaces_around_the_separator() {
    let dict = HashMap::from([("track".to_string(), " 7 / 12 ".to_string())]);

    assert_eq!(extract_tags(&dict).track, Some(7));
}

#[test]
fn empty_or_malformed_track_number_is_dropped() {
    for raw in ["", "/17", "A/17", "-1"] {
        let dict = HashMap::from([("track".to_string(), raw.to_string())]);
        assert_eq!(extract_tags(&dict).track, None, "raw = {raw:?}");
    }
}

#[test]
fn disc_number_with_total_is_parsed_from_slash_form() {
    // TPOS/DISC 常写成「碟号/总碟数」，只取碟号本身
    let dict = HashMap::from([("disc".to_string(), "1/2".to_string())]);

    assert_eq!(extract_tags(&dict).disc, Some(1));
}

#[test]
fn disc_number_falls_back_to_disk_and_tpos_keys() {
    let disk = HashMap::from([("disk".to_string(), "2".to_string())]);
    assert_eq!(extract_tags(&disk).disc, Some(2));

    let tpos = HashMap::from([("TPOS".to_string(), "3/4".to_string())]);
    assert_eq!(extract_tags(&tpos).disc, Some(3));
}

#[test]
fn zero_or_malformed_disc_number_is_dropped() {
    for raw in ["0", "0/2", "", "/2", "A/2"] {
        let dict = HashMap::from([("disc".to_string(), raw.to_string())]);
        assert_eq!(extract_tags(&dict).disc, None, "raw = {raw:?}");
    }
}

#[test]
fn year_is_parsed_from_date_prefix() {
    let date = HashMap::from([("date".to_string(), "2023-06-19".to_string())]);
    assert_eq!(extract_tags(&date).year, Some(2023));

    let year = HashMap::from([("YEAR".to_string(), "1998".to_string())]);
    assert_eq!(extract_tags(&year).year, Some(1998));
}

#[test]
fn implausible_year_is_dropped() {
    for raw in ["202", "20", "abcd", ""] {
        let dict = HashMap::from([("date".to_string(), raw.to_string())]);
        assert_eq!(extract_tags(&dict).year, None, "raw = {raw:?}");
    }
}

#[test]
fn year_with_trailing_garbage_is_dropped() {
    // 前 4 位数字后必须紧跟结尾或日期分隔符，防坏数据编造年份
    for raw in ["2023garbage", "99999", "2023619", "2023:06"] {
        let dict = HashMap::from([("date".to_string(), raw.to_string())]);
        assert_eq!(extract_tags(&dict).year, None, "raw = {raw:?}");
    }
}

#[test]
fn year_with_date_separator_is_accepted() {
    for (raw, expected) in [("2023/06/19", 2023), ("2023.06.19", 2023), ("2023 ", 2023)] {
        let dict = HashMap::from([("date".to_string(), raw.to_string())]);
        assert_eq!(extract_tags(&dict).year, Some(expected), "raw = {raw:?}");
    }
}

#[test]
fn genre_is_read_from_genre_or_tcon_keys() {
    let genre = HashMap::from([("GENRE".to_string(), "Pop".to_string())]);
    assert_eq!(extract_tags(&genre).genre.as_deref(), Some("Pop"));

    let tcon = HashMap::from([("TCON".to_string(), "Jazz".to_string())]);
    assert_eq!(extract_tags(&tcon).genre.as_deref(), Some("Jazz"));

    let blank = HashMap::from([("genre".to_string(), "   ".to_string())]);
    assert_eq!(extract_tags(&blank).genre, None);
}

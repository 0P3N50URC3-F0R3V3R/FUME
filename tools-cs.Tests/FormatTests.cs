using Xunit;

namespace Fume.Tests;

public class FormatTests
{
    [Theory]
    [InlineData(0L, "0 B")]
    [InlineData(1023L, "1023 B")]
    [InlineData(1024L, "1.0 KB")]
    [InlineData(3029L, "3.0 KB")]
    [InlineData(3L * 1024 * 1024 * 1024, "3.0 GB")]
    [InlineData(1536L * 1024 * 1024 * 1024, "1.5 TB")]
    [InlineData(5000L * 1024 * 1024 * 1024, "4.9 TB")]
    public void Bytes_are_written_as_the_tools_write_them(long size, string text) => Assert.Equal(text, Format.Bytes(size));

    [Theory]
    [InlineData(0, "0:00")]
    [InlineData(56, "0:56")]
    [InlineData(61, "1:01")]
    [InlineData(3599, "59:59")]
    [InlineData(3600, "1:00:00")]
    [InlineData(36000 + 125, "10:02:05")]
    public void A_remaining_time_is_minutes_and_seconds_or_hours(int seconds, string text) => Assert.Equal(text, Format.Duration(TimeSpan.FromSeconds(seconds)));

    [Fact]
    public void A_remaining_time_is_rounded_up_to_the_second()
    {
        Assert.Equal("0:01", Format.Duration(TimeSpan.FromMilliseconds(200)));
    }
}

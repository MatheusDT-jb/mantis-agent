using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace Cae.Migrations.Sqlite;

public class DesignTimeFactory : IDesignTimeDbContextFactory<CaeDbContext>
{
    public CaeDbContext CreateDbContext(string[] args)
    {
        var options = new DbContextOptionsBuilder<CaeDbContext>();
        DbProvider.Configure(options, DbProvider.Sqlite, "Data Source=design.db");
        return new CaeDbContext(options.Options);
    }
}
